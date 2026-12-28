import { useEffect, useState } from 'react';
import { setDesktopTheme } from '../utils/desktop';

export type ThemePreference = 'light' | 'dark' | 'system';

/**
 * Syncs Telo Theme 3 Light/Dark mode across user settings, localStorage fallback
 * (for pre-login Auth screen), `document.documentElement.dataset.theme`, and desktop shell.
 */
export function useThemeSync(themeMode?: ThemePreference): 'light' | 'dark' {
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('telo-theme-mode');
      if (saved === 'dark') return 'dark';
      if (saved === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark';
    } catch {
      // Ignore storage restrictions
    }
    return 'light';
  });

  useEffect(() => {
    const mode =
      themeMode ||
      (localStorage.getItem('telo-theme-mode') as ThemePreference | null) ||
      'light';
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const compute = (): 'light' | 'dark' => {
      if (mode === 'dark') return 'dark';
      if (mode === 'system') return mq?.matches ? 'dark' : 'light';
      return 'light';
    };
    const apply = () => {
      const next = compute();
      setResolvedTheme(next);
      document.documentElement.dataset.theme = next;
      document.documentElement.style.backgroundColor = next === 'dark' ? '#181613' : '#f8f6f2';
      void setDesktopTheme(next, mode);
    };
    apply();
    try {
      localStorage.setItem('telo-theme-mode', mode);
    } catch {
      // Ignore storage restrictions
    }
    if (mode === 'system' && mq) {
      mq.addEventListener('change', apply);
      return () => mq.removeEventListener('change', apply);
    }
  }, [themeMode]);

  return resolvedTheme;
}
