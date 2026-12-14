// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * « hush check » : un jeton GitHub stocké est-il valide, et porte-t-il les
 * droits attendus ? La valeur part vers api.github.com, et nulle part ailleurs :
 * l'adresse est fixe, les redirections sont refusées, et une valeur qui ne
 * ressemble pas à un jeton GitHub n'est jamais envoyée.
 */
import { t } from './i18n.ts';
import { HushError } from './errors.ts';

const GITHUB_TOKEN = /^(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{22,})$/;
const API = 'https://api.github.com/rate_limit';

export interface GithubReport {
  valid: boolean;
  /** `fine-grained` : GitHub n'expose pas ses permissions, rien n'est vérifiable. */
  kind: 'classic' | 'fine-grained' | 'inconnu';
  scopes: string[] | null;
  expires_at: string | null;
  /** Droits demandés et absents ; null quand ils ne sont pas vérifiables. */
  missing: string[] | null;
}

/** `repo` inclut `public_repo` ; `admin:x` inclut `write:x`, qui inclut `read:x`. */
export function grants(scope: string, wanted: string): boolean {
  if (scope === wanted) return true;
  if (scope === 'repo') return wanted === 'public_repo' || wanted === 'security_events' || wanted.startsWith('repo:');
  if (scope === 'user') return wanted === 'read:user' || wanted.startsWith('user:');
  const [level, target] = scope.split(':');
  const [wantedLevel, wantedTarget] = wanted.split(':');
  if (target === undefined || target !== wantedTarget) return false;
  return (level === 'admin' && (wantedLevel === 'write' || wantedLevel === 'read')) || (level === 'write' && wantedLevel === 'read');
}

export async function checkGithubToken(
  value: string,
  required: string[],
  request: typeof fetch = fetch,
): Promise<GithubReport> {
  const token = value.trim();
  if (!GITHUB_TOKEN.test(token)) throw new HushError(t('ce secret n’a pas la forme d’un jeton GitHub : il n’est pas envoyé'));

  let response: Response;
  try {
    response = await request(API, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'hush' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new HushError(t('GitHub injoignable : rien n’a pu être vérifié'));
  }

  const kind = token.startsWith('github_pat_') ? 'fine-grained' : token.startsWith('ghp_') || token.startsWith('gho_') ? 'classic' : 'inconnu';
  if (response.status === 401) return { valid: false, kind, scopes: null, expires_at: null, missing: null };
  if (!response.ok) throw new HushError(t('GitHub a répondu {status} : rien n’a pu être vérifié', { status: response.status }));

  const header = response.headers.get('x-oauth-scopes');
  const scopes = header === null ? null : header.split(',').map((scope) => scope.trim()).filter(Boolean);
  return {
    valid: true,
    kind,
    scopes,
    expires_at: response.headers.get('github-authentication-token-expiration'),
    missing: scopes === null ? null : required.filter((wanted) => !scopes.some((scope) => grants(scope, wanted))),
  };
}
