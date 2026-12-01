import { formatProviderHttpError } from "../config.mjs";

export async function callOpenAiCompatModel({
  apiBase,
  apiKey,
  model,
  systemPrompt,
  userText,
  timeoutMs,
}) {
  const url = `${apiBase.replace(/\/+$/, "")}/chat/completions`;
  const headers = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const body = {
    model,
    temperature: 0.1,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userText },
    ],
  };

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(250, timeoutMs)),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw formatProviderHttpError("OpenAI-compat API", response.status, errBody);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content.trim() : "";
  if (!text) {
    throw new Error("OpenAI-compat API returned empty translation output");
  }
  return text;
}
