const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = MAX_AUDIO_BYTES + 64 * 1024;

export const config = { api: { bodyParser: false } };
export const maxDuration = 60;

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

async function readRequest(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      const error = new Error("The recording is too large. Please record a shorter message.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function extractAudio(buffer, contentType) {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) throw Object.assign(new Error("Invalid audio upload. Please record again."), { status: 400 });
  const boundary = Buffer.from("--" + (boundaryMatch[1] || boundaryMatch[2]).trim());
  let cursor = 0;
  while (cursor < buffer.length) {
    const start = buffer.indexOf(boundary, cursor);
    if (start < 0) break;
    let partStart = start + boundary.length;
    if (buffer.subarray(partStart, partStart + 2).toString() === "--") break;
    if (buffer.subarray(partStart, partStart + 2).toString() === "\r\n") partStart += 2;
    const headerEnd = buffer.indexOf("\r\n\r\n", partStart);
    if (headerEnd < 0) break;
    const headers = buffer.subarray(partStart, headerEnd).toString("utf8");
    const nextBoundary = buffer.indexOf(Buffer.concat([Buffer.from("\r\n"), boundary]), headerEnd + 4);
    if (nextBoundary < 0) break;
    const disposition = headers.match(/content-disposition:\s*form-data;([^\r\n]+)/i)?.[1] || "";
    if (/name="audio"/i.test(disposition)) {
      const filename = disposition.match(/filename="([^"]*)"/i)?.[1] || "tamil-recording.webm";
      const mime = headers.match(/content-type:\s*([^\r\n]+)/i)?.[1]?.trim() || "audio/webm";
      const data = buffer.subarray(headerEnd + 4, nextBoundary);
      return { data, filename: filename.replace(/[^\w.-]/g, "_").slice(0, 100), mime };
    }
    cursor = nextBoundary + 2;
  }
  throw Object.assign(new Error("No audio recording was received. Please record again."), { status: 400 });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "Use POST to send an audio recording." });
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return send(res, 503, { error: "TamilType's AI service is not connected. The site owner needs to add OPENAI_API_KEY in Vercel." });
  }

  try {
    const contentType = req.headers["content-type"] || "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      return send(res, 400, { error: "Invalid upload format. Please record again." });
    }
    const body = await readRequest(req);
    const audio = extractAudio(body, contentType);
    if (!audio.data.length || audio.data.length < 900) {
      return send(res, 400, { error: "The recording is too short. Please speak for a little longer." });
    }
    if (audio.data.length > MAX_AUDIO_BYTES) {
      return send(res, 413, { error: "This recording is too large. Please record a shorter message." });
    }

    const form = new FormData();
    const file = new Blob([audio.data], { type: audio.mime });
    form.append("file", file, audio.filename);
    form.append("model", "gpt-4o-mini-transcribe");
    form.append("language", "ta");
    form.append("response_format", "json");
    form.append("prompt", "Transcribe the spoken Tamil exactly in Tamil script. Preserve the speaker's words and meaning. Do not translate into English. Add natural punctuation and spacing.");

    const upstream = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey },
      body: form
    });
    const result = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      console.error("TamilType transcription provider error:", upstream.status, result?.error?.message || "Unknown error");
      if (upstream.status === 401) return send(res, 502, { error: "The AI service key is not valid. The site owner needs to update OPENAI_API_KEY in Vercel." });
      if (upstream.status === 429) return send(res, 429, { error: "The AI service is busy or its usage limit has been reached. Please try again later." });
      return send(res, 502, { error: "The AI service could not process this recording. Please try again." });
    }
    return send(res, 200, { text: result.text || "" });
  } catch (error) {
    console.error("TamilType API error:", error);
    return send(res, error.status || 500, { error: error.message || "Something went wrong while transcribing. Please try again." });
  }
}