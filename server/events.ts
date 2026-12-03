import type { IncomingMessage, ServerResponse } from 'node:http';
import { SECURITY_HEADERS } from './http.ts';

export type EventType = 'data' | 'plan' | 'progress' | 'clock' | 'layout';

/** 프로젝트별 서버 전송 이벤트(SSE). 화면은 이벤트를 받으면 필요한 데이터를 다시 불러온다. */
export class Hub {
  subs = new Map<number, Set<ServerResponse>>();
  timer: ReturnType<typeof setInterval>;

  constructor() {
    this.timer = setInterval(() => {
      for (const set of this.subs.values()) for (const res of set) res.write(': ping\n\n');
    }, 25_000);
    this.timer.unref();
  }

  subscribe(pid: number, req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...SECURITY_HEADERS,
    });
    res.write('retry: 3000\n\n');
    let set = this.subs.get(pid);
    if (!set) this.subs.set(pid, (set = new Set()));
    set.add(res);
    req.on('close', () => {
      set!.delete(res);
      if (!set!.size) this.subs.delete(pid);
    });
  }

  publish(pid: number, type: EventType): void {
    const set = this.subs.get(pid);
    if (!set) return;
    const msg = `event: change\ndata: ${JSON.stringify({ type, at: Date.now() })}\n\n`;
    for (const res of set) res.write(msg);
  }

  close(): void {
    clearInterval(this.timer);
    for (const set of this.subs.values()) for (const res of set) res.end();
    this.subs.clear();
  }
}
