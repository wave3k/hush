import { approveRequest, getRequest, type ApproveOptions } from '../../src/requests.ts';
import type { VaultContext } from '../../src/vault.ts';

/** Accorde la demande telle qu'elle vient d'être lue, comme le fait un humain. */
export const approveAsShown = (ctx: VaultContext, id: string, options: Partial<ApproveOptions> = {}) =>
  approveRequest(ctx, id, { digest: getRequest(ctx, id).digest, ...options });
