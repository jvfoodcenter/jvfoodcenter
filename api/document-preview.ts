/**
 * Vercel Function: /api/document-preview?token=...
 * Proxy HTML dokumen dari Supabase secara streaming agar HP mulai menerima
 * halaman tanpa menunggu seluruh dokumen selesai diunduh.
 */
const SUPABASE_URL = (process.env.SUPABASE_URL || "https://lokregjqsmohzsxkkcoj.supabase.co").replace(/\/$/, "");
const CACHE_CONTROL = "private, max-age=45, stale-while-revalidate=15";

function textError(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method tidak didukung.", {
        status: 405,
        headers: { "Allow": "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    const token = new URL(request.url).searchParams.get("token") || "";
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return textError("Tautan dokumen tidak valid.", 404);

    try {
      const upstreamUrl = `${SUPABASE_URL}/functions/v1/document-preview?token=${encodeURIComponent(token)}`;
      const upstream = await fetch(upstreamUrl, {
        method: "GET",
        headers: { "Accept": "text/html" },
        redirect: "follow",
        cache: "no-store",
      });

      if (!upstream.ok) {
        const message = await upstream.text();
        return textError(message || "Dokumen tidak ditemukan atau tautannya sudah tidak berlaku.", upstream.status);
      }
      if (!upstream.body) return textError("Server tidak mengirim isi dokumen.", 502);

      // Baca hanya bagian awal untuk memastikan respons benar-benar HTML.
      // Sisa dokumen langsung diteruskan (streaming), tidak ditampung seluruhnya.
      const reader = upstream.body.getReader();
      const prefixChunks: Uint8Array[] = [];
      let prefixLength = 0;
      while (prefixLength < 512) {
        const part = await reader.read();
        if (part.done) break;
        prefixChunks.push(part.value);
        prefixLength += part.value.byteLength;
      }
      const prefix = new TextDecoder().decode(
        prefixChunks.length === 1 ? prefixChunks[0] : concatenate(prefixChunks),
      ).trimStart().toLowerCase();
      if (!(prefix.startsWith("<!doctype html") || prefix.startsWith("<html"))) {
        await reader.cancel().catch(() => undefined);
        return textError("Server pratinjau tidak mengembalikan dokumen HTML yang valid.", 502);
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of prefixChunks) controller.enqueue(chunk);
          void pump();
          async function pump() {
            try {
              while (true) {
                const part = await reader.read();
                if (part.done) break;
                controller.enqueue(part.value);
              }
              controller.close();
            } catch (error) {
              controller.error(error);
            }
          }
        },
        cancel() {
          return reader.cancel();
        },
      });

      return new Response(request.method === "HEAD" ? null : stream, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": CACHE_CONTROL,
          "X-Content-Type-Options": "nosniff",
          "X-Robots-Tag": "noindex, nofollow, noarchive",
          "Referrer-Policy": "no-referrer",
          "X-Document-Preview-Proxy": "vercel-html-proxy-v2-stream",
        },
      });
    } catch (error) {
      console.error("DOCUMENT_PREVIEW_PROXY_ERROR", error);
      return textError("Pratinjau dokumen sementara tidak dapat diakses. Silakan coba kembali.", 502);
    }
  },
};

function concatenate(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
