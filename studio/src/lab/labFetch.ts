export async function labJson<T>(url: string, init?: RequestInit): Promise<T> {
  const { headers: customHeaders, ...rest } = init ?? {};
  const res = await fetch(url, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...(customHeaders as Record<string, string> | undefined),
    },
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}
