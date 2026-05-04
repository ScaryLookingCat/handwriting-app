import { useState } from "react";

const API_KEY = import.meta.env.VITE_OR_KEY;

export default function App() {
  const [image, setImage] = useState(null);
  const [imageBase64, setImageBase64] = useState(null);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);

  const handlePhoto = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    setImage(URL.createObjectURL(file));
    const reader = new FileReader();
    reader.onload = () => setImageBase64(reader.result.split(",")[1]);
    reader.readAsDataURL(file);
  };

  const extractText = async () => {
    if (!imageBase64) return;
    setLoading(true);
    try {
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${API_KEY}`
        },
        body: JSON.stringify({
          model: "google/gemini-2.0-flash-exp:free",
          messages: [{
            role: "user",
            content: [
              { type: "text", text: "Extract all handwritten text from this image. Return only the text, nothing else." },
              { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imageBase64}` } }
            ]
          }]
        })
      });
      const data = await response.json();
      setText(data.choices[0].message.content);
    } catch (err) {
      setText("Error reading handwriting. Please try again.");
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