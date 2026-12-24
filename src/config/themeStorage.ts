/*
 * Client-side theme preference cache.
 *
 * THEME_PREFERENCE_KEY is internal. public/theme-init.js (the pre-paint
 * script, which cannot import this module) repeats it, so a change updates
 * it too.
 */

export const THEME_PREFERENCE_KEY = 'theme-preference';

export type ThemePreference = 'light' | 'dark' | 'system';

export type ResolvedTheme = 'light' | 'dark';
