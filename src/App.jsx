import { useState } from "react";

const OPENROUTER_KEY = import.meta.env.VITE_OPENROUTER_API_KEY;
/** Paid Gemini on OpenRouter (see https://openrouter.ai/models?q=gemini). Override in .env. */
const OPENROUTER_MODEL =
  import.meta.env.VITE_OPENROUTER_MODEL || "google/gemini-2.5-flash";
const MAX_COMPLETION_TOKENS = Math.min(
  8192,
  Math.max(256, Number(import.meta.env.VITE_OPENROUTER_MAX_TOKENS) || 1024)
);

const VISION_MAX_EDGE = Math.min(
  2048,
  Math.max(512, Number(import.meta.env.VITE_OPENROUTER_IMAGE_MAX_EDGE) || 1280)
);

const RETRIES_ON_429 = Math.min(
  8,
  Math.max(1, Number(import.meta.env.VITE_OPENROUTER_429_RETRIES) || 5)
);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal) {
  if (headerVal == null || headerVal === "") return null;
  const n = Number(headerVal);
  if (Number.isFinite(n) && n >= 0) return Math.min(120_000, Math.round(n * 1000));
  const when = Date.parse(headerVal);
  if (Number.isFinite(when)) return Math.min(120_000, Math.max(0, when - Date.now()));
  return null;
}

function isOpenRouterRateLimited(response, data) {
  if (response.status === 429) return true;
  const code = data?.error?.code;
  if (code === 429 || code === "429") return true;
  const msg = data?.error?.message;
  if (typeof msg === "string" && /rate.?limit|too many requests|429|temporarily rate-limited/i.test(msg)) {
    return true;
  }
  return false;
}

function describeOpenRouterFailure(data) {
  const e = data?.error;
  const bits = [];
  if (e?.message) bits.push(e.message);
  if (e?.code != null) bits.push(`code ${e.code}`);
  const meta = e?.metadata;
  if (meta && typeof meta === "object") {
    for (const key of ["raw", "provider_name", "model_slug", "reason"]) {
      const v = meta[key];
      if (v == null) continue;
      if (typeof v === "string") bits.push(v);
      else
        try {
          bits.push(`${key}: ${JSON.stringify(v)}`);
        } catch {
          /* ignore */
        }
    }
    if (bits.length <= 2) {
      try {
        const extra = JSON.stringify(meta);
        if (extra && extra !== "{}") bits.push(extra);
      } catch {
        /* ignore */
      }
    }
  }
  const ch = data?.choices?.[0];
  if (ch?.finish_reason && ch.finish_reason !== "stop") {
    bits.push(`finish_reason: ${ch.finish_reason}`);
  }
  if (ch?.message?.refusal) bits.push(String(ch.message.refusal));
  const joined = bits.filter(Boolean).join(" — ");
  if (joined) return joined;
  try {
    return JSON.stringify(e ?? data).slice(0, 900);
  } catch {
    return "Unknown error (see browser console Network tab for response body).";
  }
}

/** Smaller JPEG payloads avoid flaky provider limits on free tiers. */
async function shrinkImageForVision(mimeType, base64) {
  const dataUrl = `data:${mimeType};base64,${base64}`;
  const img = new Image();
  img.decoding = "async";
  await new Promise((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("Could not decode image for upload."));
    img.src = dataUrl;
  });
  let { width, height } = img;
  const maxEdge = VISION_MAX_EDGE;
  if (width > maxEdge || height > maxEdge) {
    if (width >= height) {
      height = Math.round((height * maxEdge) / width);
      width = maxEdge;
    } else {
      width = Math.round((width * maxEdge) / height);
      height = maxEdge;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas not available.");
  ctx.drawImage(img, 0, 0, width, height);
  const jpegDataUrl = canvas.toDataURL("image/jpeg", 0.88);
  const m = /^data:image\/jpeg;base64,(.+)$/.exec(jpegDataUrl);
  if (!m) throw new Error("Could not encode image as JPEG.");
  return { mimeType: "image/jpeg", base64: m[1] };
}

export default function App() {
  const [image, setImage] = useState(null);
  const [imageBase64, setImageBase64] = useState(null);
  const [imageMimeType, setImageMimeType] = useState("image/jpeg");
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);

  const handlePhoto = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    setImage(URL.createObjectURL(file));
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
      if (match) {
        setImageMimeType(match[1]);
        setImageBase64(match[2]);
      } else {
        setImageMimeType(file.type || "image/jpeg");
        setImageBase64(dataUrl.split(",")[1]);
      }
    };
    reader.readAsDataURL(file);
  };

  const extractText = async () => {
    if (!imageBase64) return;
    if (!OPENROUTER_KEY) {
      setText(
        "Missing VITE_OPENROUTER_API_KEY. Add your OpenRouter key to .env and restart the dev server."
      );
      return;
    }
    setLoading(true);
    try {
      let sendMime = imageMimeType;
      let sendB64 = imageBase64;
      try {
        const shrunk = await shrinkImageForVision(imageMimeType, imageBase64);
        sendMime = shrunk.mimeType;
        sendB64 = shrunk.base64;
      } catch (shrinkErr) {
        console.warn("Image shrink skipped:", shrinkErr);
      }

      const body = JSON.stringify({
        model: OPENROUTER_MODEL,
        max_tokens: MAX_COMPLETION_TOKENS,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Extract all handwritten text from this image. Return only the text, nothing else.",
              },
              {
                type: "image_url",
                image_url: {
                  url: `data:${sendMime};base64,${sendB64}`,
                },
              },
            ],
          },
        ],
      });

      let lastFail = { status: 0, data: null };
      for (let attempt = 0; attempt < RETRIES_ON_429; attempt++) {
        const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${OPENROUTER_KEY}`,
            "HTTP-Referer": window.location.origin,
            "X-Title": "Handwriting Reader",
          },
          body,
        });
        const data = await response.json();
        lastFail = { status: response.status, data };

        if (isOpenRouterRateLimited(response, data) && attempt < RETRIES_ON_429 - 1) {
          const fromHeader =
            parseRetryAfterMs(response.headers.get("retry-after")) ??
            parseRetryAfterMs(response.headers.get("Retry-After"));
          const backoff = Math.min(45_000, 2000 * 2 ** attempt);
          const waitMs = fromHeader ?? backoff;
          console.warn(
            `OpenRouter rate limited (attempt ${attempt + 1}/${RETRIES_ON_429}), waiting ${waitMs}ms`
          );
          await sleep(waitMs);
          continue;
        }

        if (!response.ok) {
          setText(`OpenRouter error: ${describeOpenRouterFailure(data)}`);
          console.error("OpenRouter /chat/completions", response.status, data);
          return;
        }

        const choice = data?.choices?.[0];
        if (!choice && data?.error) {
          if (isOpenRouterRateLimited(response, data) && attempt < RETRIES_ON_429 - 1) {
            const waitMs = Math.min(45_000, 2000 * 2 ** attempt);
            await sleep(waitMs);
            continue;
          }
          setText(`OpenRouter error: ${describeOpenRouterFailure(data)}`);
          console.error("OpenRouter response with error", data);
          return;
        }

        const fr = choice?.finish_reason;
        if (fr && fr !== "stop") {
          setText(`OpenRouter error: ${describeOpenRouterFailure(data)}`);
          console.error("OpenRouter finish_reason", fr, data);
          return;
        }

        const content = choice?.message?.content;
        const out = typeof content === "string" ? content : "";
        setText(out || "No text returned. Try another photo or model.");
        return;
      }

      setText(
        `OpenRouter error: ${describeOpenRouterFailure(lastFail.data)} — Tried ${RETRIES_ON_429} times. For higher free limits, add Google AI Studio under OpenRouter: https://openrouter.ai/settings/integrations`
      );
      console.error("OpenRouter exhausted retries", lastFail);
    } catch (err) {
      setText(
        err instanceof Error ? err.message : "Error reading handwriting. Please try again."
      );
      console.error(err);
    }
    setLoading(false);
  };

  const speak = () => {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    window.speechSynthesis.speak(utterance);
  };

  const stop = () => window.speechSynthesis.cancel();

  return (
    <div style={{ padding: "2rem", maxWidth: "600px", margin: "0 auto", fontFamily: "sans-serif" }}>
      <h1 style={{ fontSize: "2rem" }}>Handwriting Reader</h1>

      <input
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handlePhoto}
        style={{ fontSize: "1.2rem", marginBottom: "1rem", display: "block" }}
      />

      {image && (
        <img
          src={image}
          alt="preview"
          style={{ width: "100%", borderRadius: "8px", marginBottom: "1rem" }}
        />
      )}

      <button
        onClick={extractText}
        disabled={!imageBase64 || loading}
        style={{ fontSize: "1.2rem", padding: "0.75rem 1.5rem", marginRight: "1rem", cursor: "pointer" }}
      >
        {loading ? "Reading..." : "Extract Text"}
      </button>

      {text && (
        <div style={{ marginTop: "1.5rem" }}>
          <h2 style={{ fontSize: "1.4rem" }}>Extracted Text:</h2>
          <p style={{ fontSize: "1.2rem", lineHeight: "1.8", background: "#f4f4f4", padding: "1rem", borderRadius: "8px" }}>
            {text}
          </p>
          <button
            onClick={speak}
            style={{ fontSize: "1.2rem", padding: "0.75rem 1.5rem", marginRight: "1rem", marginTop: "1rem", cursor: "pointer" }}
          >
            Read Aloud
          </button>
          <button
            onClick={stop}
            style={{ fontSize: "1.2rem", padding: "0.75rem 1.5rem", marginTop: "1rem", cursor: "pointer" }}
          >
            Stop
          </button>
        </div>
      )}
    </div>
  );
}