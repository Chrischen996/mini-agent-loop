/**
 * usePhaseGuard - React hook for Ink TUI components
 * Automatically manages permission mode lifecycle with useEffect cleanup.
 * Guarantees no permission mode leaks across component unmounts / re-renders.
 */

import { useEffect, useRef } from 'react';
import type { PermissionMode, PermissionManager } from '../../permissions.ts';

/**
 * React hook that sets target permission mode when component mounts,
 * and automatically restores previous mode when component unmounts.
 *
 * Usage:
 * ```tsx
 * usePhaseGuard(permissionManager, 'bypass');
 * // All component logic runs under bypass mode while mounted
 * // Auto restore to previous mode on unmount, no manual finally needed
 * ```
 *
 * Features:
 * - Strict mode safe: double mount → double restore, no state leaks
 * - Mode change detection: if targetMode prop changes, automatically re-switch
 * - No stale closure issues: ref tracks latest permission manager reference
 */
export function usePhaseGuard(
  permissionManager: PermissionManager,
  targetMode: PermissionMode
): void {
  const previousModeRef = useRef<PermissionMode | null>(null);
  const permissionManagerRef = useRef<PermissionManager>(permissionManager);

  useEffect(() => {
    permissionManagerRef.current = permissionManager;
  }, [permissionManager]);

  useEffect(() => {
    const pm = permissionManagerRef.current;
    previousModeRef.current = pm.getMode();
    pm.setMode(targetMode, 'workflow');

    return () => {
      if (previousModeRef.current !== null) {
        pm.setMode(previousModeRef.current, 'workflow');
        previousModeRef.current = null;
      }
    };
  }, [targetMode]);
}

/**
 * Shortcut hook that directly enters bypass mode for the component lifetime.
 * Equivalent to usePhaseGuard(permissionManager, 'bypass').
 */
export function useBypassMode(permissionManager: PermissionManager): void {
  usePhaseGuard(permissionManager, 'bypass');
}

/**
 * Shortcut hook that directly enters plan mode for the component lifetime.
 * Equivalent to usePhaseGuard(permissionManager, 'plan').
 */
export function usePlanMode(permissionManager: PermissionManager): void {
  usePhaseGuard(permissionManager, 'plan');
}
