import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Repo } from './repo.ts';

export type Role = 'admin' | 'staff';
export const ROLE_LABEL: Record<Role, string> = { admin: '운영자', staff: '현장 담당자' };

const COOKIE = 'sf_session';
const SESSION_HOURS = 12;

function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyHash(pw: string, stored: string): boolean {
  const [alg, saltB64, hashB64] = stored.split('$');
  if (alg !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const got = scryptSync(pw, Buffer.from(saltB64, 'base64'), expected.length);
  return timingSafeEqual(expected, got);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class Auth {
  repo: Repo;
  secret: Buffer;
  secureCookie: boolean;
  constructor(repo: Repo, dataDir: string, opts: { secureCookie?: boolean; log?: (msg: string) => void } = {}) {
    this.repo = repo;
    this.secureCookie = !!opts.secureCookie;
    let secret = repo.getMeta('session_secret');
    if (!secret) {
      secret = randomBytes(32).toString('base64');
      repo.setMeta('session_secret', secret);
    }
    this.secret = Buffer.from(secret, 'base64');
    // 환경 변수로 정하지 않았고 저장된 비밀번호도 없으면 처음 한 번 만들어 파일로 남긴다
    const created: string[] = [];
    for (const role of ['admin', 'staff'] as Role[]) {
      if (this.envPassword(role) || repo.getMeta(`${role}_password`)) continue;
      const pw = randomBytes(9).toString('base64url');
      repo.setMeta(`${role}_password`, hashPassword(pw));
      created.push(`${ROLE_LABEL[role]}(${role}): ${pw}`);
    }
    if (created.length && dataDir !== ':memory:') {
      const file = join(dataDir, 'initial-passwords.txt');
      writeFileSync(file, `SeatFlow 초기 비밀번호 (확인 후 이 파일을 지우세요)\n${created.join('\n')}\n`, { mode: 0o600 });
      try {
        chmodSync(file, 0o600);
      } catch {
        // 권한 변경이 안 되는 파일 시스템
      }
      opts.log?.(`초기 비밀번호를 만들었습니다: ${file}`);
    }
  }

  private envPassword(role: Role): string | undefined {
    const v = process.env[role === 'admin' ? 'SEATFLOW_ADMIN_PASSWORD' : 'SEATFLOW_STAFF_PASSWORD'];
    return v && v.length ? v : undefined;
  }

  setPassword(role: Role, pw: string): void {
    this.repo.setMeta(`${role}_password`, hashPassword(pw));
  }

  check(role: Role, pw: string): boolean {
    const env = this.envPassword(role);
    if (env) return safeEqual(env, pw);
    const stored = this.repo.getMeta(`${role}_password`);
    return !!stored && verifyHash(pw, stored);
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url');
  }

  issue(role: Role): string {
    const payload = Buffer.from(JSON.stringify({ r: role, e: Date.now() + SESSION_HOURS * 3600_000 })).toString('base64url');
    const value = `${payload}.${this.sign(payload)}`;
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${this.secureCookie ? '; Secure' : ''}`;
  }

  clearCookie(): string {
    return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${this.secureCookie ? '; Secure' : ''}`;
  }

  roleOf(req: IncomingMessage): Role | null {
    const raw = req.headers.cookie ?? '';
    const m = raw.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
    if (!m) return null;
    const [payload, sig] = m.slice(COOKIE.length + 1).split('.');
    if (!payload || !sig || !safeEqual(this.sign(payload), sig)) return null;
    try {
      const { r, e } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { r: Role; e: number };
      if (e < Date.now() || (r !== 'admin' && r !== 'staff')) return null;
      return r;
    } catch {
      return null;
    }
  }
}
