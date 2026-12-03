export class ApiError extends Error {
  status: number;
  data: Record<string, unknown>;
  constructor(status: number, message: string, data: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown, opts: { file?: Blob } = {}): Promise<T> {
  const headers: Record<string, string> = { 'x-seatflow': '1' };
  let payload: BodyInit | undefined;
  if (opts.file) {
    payload = opts.file;
    headers['content-type'] = 'application/octet-stream';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin' });
  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    // 본문 없음
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/e/') && path !== '/api/login') window.dispatchEvent(new Event('seatflow:unauthorized'));
    throw new ApiError(res.status, String(data.error ?? `요청 실패 (${res.status})`), data);
  }
  return data as T;
}

export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body?: unknown) => api<T>('POST', path, body ?? {});
export const patch = <T = any>(path: string, body: unknown) => api<T>('PATCH', path, body);
export const del = <T = any>(path: string) => api<T>('DELETE', path);

/** 파일 내려받기 (쿠키 인증 그대로 사용) */
export function download(path: string): void {
  const a = document.createElement('a');
  a.href = path;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
