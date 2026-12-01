// Minimal Telegram Bot API client (plain fetch, no third-party library).

export type Tg = {
  call: (method: string, body: Record<string, unknown>) => Promise<any>;
};

export function telegramClient(token: string, fetchFn: typeof fetch = fetch): Tg {
  return {
    async call(method, body) {
      const res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!data.ok) {
        // Never include the token in errors or logs.
        throw new Error(`telegram ${method} failed: ${data.description ?? res.status}`);
      }
      return data.result;
    },
  };
}
