export const palettes = {
  // Follows Orca's own theme: its background and text, and symbol colors that switch with the light/dark scheme.
  // CSS-only values (var, light-dark), so this palette is not exported as an Orca theme file.
  orca: { title: 'Orca (follows theme)', background: 'var(--orca-background, #1e1f22)', foreground: 'var(--orca-foreground, #dfe1e5)', keyword: 'light-dark(#0033b3, #c678dd)', string: 'light-dark(#067d17, #98c379)', number: 'light-dark(#1750eb, #d19a66)', type: 'light-dark(#006b76, #e5c07b)', method: 'light-dark(#795e26, #61afef)', field: 'light-dark(#871094, #e06c75)', parameter: 'light-dark(#6e5a00, #d19a66)', variable: 'var(--orca-foreground, #dfe1e5)', constant: 'light-dark(#871094, #d19a66)', annotation: 'light-dark(#807000, #56b6c2)', comment: 'light-dark(#69716b, #7f848e)' },
  onedark: { title: 'One Dark', background: '#282c34', foreground: '#abb2bf', keyword: '#c678dd', string: '#98c379', number: '#d19a66', type: '#e5c07b', method: '#61afef', field: '#e06c75', parameter: '#d19a66', variable: '#abb2bf', constant: '#d19a66', annotation: '#56b6c2', comment: '#7f848e' },
  idea: { title: 'IDEA Dark', background: '#1e1f22', foreground: '#bcbec4', keyword: '#cf8e6d', string: '#6aab73', number: '#2aacb8', type: '#56b6c2', method: '#e5c07b', field: '#c77dbb', parameter: '#d5b778', variable: '#bcbec4', constant: '#c77dbb', annotation: '#b3ae60', comment: '#92969e' }
} as const;
export type PaletteName = keyof typeof palettes;
export const paletteName = (value: unknown): PaletteName => value === 'idea' ? 'idea' : value === 'onedark' ? 'onedark' : 'orca';
