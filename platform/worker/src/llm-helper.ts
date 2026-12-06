// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { BYOKCredentials } from "@quality/shared";

export interface SimpleLLMClient {
  complete(systemPrompt: string, userPrompt: string): Promise<string>;
}

export function createBYOKChatClient(creds: BYOKCredentials): SimpleLLMClient {
  return {
    async complete(systemPrompt: string, userPrompt: string): Promise<string> {
      const protocol = (creds.protocol || creds.provider || "openai").toLowerCase();
      const model = creds.model || (protocol.includes("anthropic") ? "claude-sonnet-4-5" : "gpt-4o-mini");

      if (protocol.includes("anthropic")) {
        const url = creds.url
          ? `${creds.url.replace(/\/+$/, "")}/v1/messages`
          : "https://api.anthropic.com/v1/messages";
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": creds.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: 1500,
            system: systemPrompt,
            messages: [{ role: "user", content: userPrompt }],
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          throw new Error(`Anthropic HTTP ${res.status}: ${await res.text()}`);
        }
        const data = (await res.json()) as { content?: Array<{ text?: string }> };
        return data.content?.[0]?.text || "";
      }

      const base = (creds.url || "https://api.openai.com/v1").replace(/\/+$/, "");
      const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
      const authHeader = creds.authHeader || "Authorization";
      const authValue = authHeader.toLowerCase() === "authorization" ? `Bearer ${creds.apiKey}` : creds.apiKey;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [authHeader]: authValue,
        },
        body: JSON.stringify({
          model,
          max_tokens: 1500,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        throw new Error(`LLM HTTP ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return data.choices?.[0]?.message?.content || "";
    },
  };
}
