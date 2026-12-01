import { formatProviderHttpError } from "../config.mjs";

export async function callGeminiModel({ apiBase, apiKey, model, systemPrompt, userText, timeoutMs }) {
  const url = `${apiBase}/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    system_instruction: {
      parts: [{ text: systemPrompt }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: userText }],
      },
    ],
    generationConfig: {
      temperature: 0.1,
    },
  };

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(250, timeoutMs)),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw formatProviderHttpError("Gemini API", response.status, errBody);
  }

  const data = await response.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("")
    .trim();

  if (!text) {
    throw new Error("Gemini API returned empty translation output");
  }
  return text;
}
