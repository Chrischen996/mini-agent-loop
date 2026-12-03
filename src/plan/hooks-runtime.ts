/**
 * Phase Guard Runtime Hooks - Non-React version for loop / server / CLI
 * Pure synchronous / asynchronous context management utilities, zero dependencies.
 * No React imports, works in any Node.js runtime.
 */

import type { PermissionMode, PermissionManager } from '../permissions.ts';

/**
 * Phase guard context manager (sync version)
 * Automatically enters target permission mode on construction,
 * and guarantees restoration to previous mode when exiting the callback scope.
 *
 * Usage:
 * ```ts
 * using _guard = phaseGuardSync(permissionManager, 'bypass');
 * // All code here runs under bypass mode
 * // Automatically restores previous mode when leaving scope, even on throw
 * ```
 *
 * For Node.js >= 22, you can use the explicit dispose() method manually.
 */
export function phaseGuardSync(
  permissionManager: PermissionManager,
  targetMode: PermissionMode
): Disposable {
  const previousMode = permissionManager.getMode();
  permissionManager.setMode(targetMode, 'workflow');

  return {
    [Symbol.dispose]() {
      permissionManager.setMode(previousMode, 'workflow');
    },
  };
}

/**
 * Async phase guard context manager
 * Supports async callback execution, still guarantees mode restoration even on exceptions.
 *
 * Usage:
 * ```ts
 * await phaseGuard(permissionManager, 'bypass', async () => {
 *   // All async operations here run under bypass mode
 *   // Automatically restore mode after callback returns or throws
 * });
 * ```
 */
export async function phaseGuard<T>(
  permissionManager: PermissionManager,
  targetMode: PermissionMode,
  callback: () => Promise<T>
): Promise<T> {
  const previousMode = permissionManager.getMode();
  permissionManager.setMode(targetMode, 'workflow');

  try {
    return await callback();
  } finally {
    permissionManager.setMode(previousMode, 'workflow');
  }
}

/**
 * Synchronous phase guard wrapper
 * Wraps a synchronous function to run under the specified permission mode.
 */
export function wrapWithPhaseGuard<T extends (...args: any[]) => any>(
  permissionManager: PermissionManager,
  targetMode: PermissionMode,
  fn: T
): (...args: Parameters<T>) => ReturnType<T> {
  return (...args) => {
    using _guard = phaseGuardSync(permissionManager, targetMode);
    return fn(...args);
  };
}

/**
 * Asynchronous phase guard wrapper
 * Wraps an async function to run under the specified permission mode.
 */
export function wrapWithAsyncPhaseGuard<T extends (...args: any[]) => Promise<any>>(
  permissionManager: PermissionManager,
  targetMode: PermissionMode,
  fn: T
): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>> {
  return async (...args) => {
    const previousMode = permissionManager.getMode();
    permissionManager.setMode(targetMode, 'workflow');
    try {
      return await fn(...args);
    } finally {
      permissionManager.setMode(previousMode, 'workflow');
    }
  };
}
