// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * « Job Object » de Windows : le seul moyen d'arrêter les sous-processus d'une
 * commande déjà terminée. « taskkill /t » part du PID racine et ne retrouve plus
 * les orphelins. Le job les garde tous, et le noyau l'arrête aussi si Hush meurt.
 */
import { dlopen, FFIType, ptr } from 'bun:ffi';

const EXTENDED_LIMIT_INFORMATION = 9;
/** Taille de JOBOBJECT_EXTENDED_LIMIT_INFORMATION en 64 bits, et place de LimitFlags. */
const LIMIT_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;
const KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE_AND_QUOTA = 0x0001 | 0x0100;

const load = () =>
  dlopen('kernel32.dll', {
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  }).symbols;

let kernel32: ReturnType<typeof load> | undefined;

export interface Job {
  /** Arrête tout ce qui est dans le job. */
  terminate(): boolean;
  /** Rend le job sans rien arrêter : la commande a fini d'elle-même. */
  release(): void;
}

/** Place le processus `pid` dans un job neuf ; `null` si Windows le refuse. */
export function createJob(pid: number): Job | null {
  try {
    const k = (kernel32 ??= load());
    const job = k.CreateJobObjectW(null, null);
    if (!job) return null;

    const limit = (flags: number): boolean => {
      const info = new Uint8Array(LIMIT_SIZE);
      new DataView(info.buffer).setUint32(LIMIT_FLAGS_OFFSET, flags, true);
      return k.SetInformationJobObject(job, EXTENDED_LIMIT_INFORMATION, ptr(info), LIMIT_SIZE) !== 0;
    };

    const handle = k.OpenProcess(PROCESS_TERMINATE_AND_QUOTA, 0, pid);
    const assigned = handle !== null && limit(KILL_ON_JOB_CLOSE) && k.AssignProcessToJobObject(job, handle) !== 0;
    if (handle) k.CloseHandle(handle);
    if (!assigned) {
      k.CloseHandle(job);
      return null;
    }

    return {
      terminate: () => k.TerminateJobObject(job, 1) !== 0,
      release: () => {
        limit(0);
        k.CloseHandle(job);
      },
    };
  } catch {
    return null;
  }
}
