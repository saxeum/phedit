'use strict';

// Tokyo Night Storm as Neovim highlights, for the grid UI. Main-process only:
// nvim-backend.js appends this Lua to the wiring it installs in the engine.
//
// Applied only when the user has no `colorscheme` (`g:colors_name` is nil),
// because the app must not override a user's theme. Before the grid UI the
// palette reached the screen through the renderer; now the screen is Neovim's
// cells, so the palette has to be a highlight set.
//
// Colours are the published Tokyo Night Storm values (folke/tokyonight.nvim),
// restricted to the groups a stock `-u NONE` instance can produce.

const COLORS = {
  bg: '#24283b',
  bgDark: '#1b1e2d',
  bgFloat: '#1d202f',
  fg: '#c0caf5',
  fgDim: '#a9b1d6',
  comment: '#565f89',
  dark3: '#545c7e',
  dark5: '#737aa2',
  lineNr: '#3b4261',
  cursorLine: '#292e42',
  selection: '#283457',
  red: '#f7768e',
  orange: '#ff9e64',
  yellow: '#e0af68',
  green: '#9ece6a',
  teal: '#73daca',
  cyan: '#7dcfff',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  purple: '#9d7cd8',
  operator: '#89ddff',
  type: '#2ac3de',
  terminalBlack: '#414868',
  incSearchBg: '#ff9e64',
  incSearchFg: '#15161e',
  searchBg: '#3d59a1',
};

// [group, spec] where spec keys are Neovim's `nvim_set_hl` keys.
const GROUPS = [
  ['Normal', { fg: COLORS.fg, bg: COLORS.bg }],
  ['NormalNC', { fg: COLORS.fg, bg: COLORS.bg }],
  ['NormalFloat', { fg: COLORS.fg, bg: COLORS.bgFloat }],
  ['Cursor', { fg: COLORS.bg, bg: COLORS.fg }],
  ['CursorIM', { fg: COLORS.bg, bg: COLORS.fg }],
  ['CursorLine', { bg: COLORS.cursorLine }],
  ['CursorColumn', { bg: COLORS.cursorLine }],
  ['LineNr', { fg: COLORS.lineNr }],
  ['CursorLineNr', { fg: COLORS.dark5, bold: true }],
  ['Comment', { fg: COLORS.comment, italic: true }],
  ['Constant', { fg: COLORS.orange }],
  ['String', { fg: COLORS.green }],
  ['Character', { fg: COLORS.green }],
  ['Number', { fg: COLORS.orange }],
  ['Boolean', { fg: COLORS.orange }],
  ['Identifier', { fg: COLORS.blue }],
  ['Function', { fg: COLORS.blue }],
  ['Statement', { fg: COLORS.magenta }],
  ['Conditional', { fg: COLORS.magenta }],
  ['Repeat', { fg: COLORS.magenta }],
  ['Label', { fg: COLORS.magenta }],
  ['Keyword', { fg: COLORS.magenta, italic: true }],
  ['Exception', { fg: COLORS.magenta }],
  ['Operator', { fg: COLORS.operator }],
  ['PreProc', { fg: COLORS.magenta }],
  ['Include', { fg: COLORS.magenta }],
  ['Define', { fg: COLORS.magenta }],
  ['Macro', { fg: COLORS.magenta }],
  ['Type', { fg: COLORS.type }],
  ['StorageClass', { fg: COLORS.type }],
  ['Structure', { fg: COLORS.type }],
  ['Typedef', { fg: COLORS.type }],
  ['Special', { fg: COLORS.cyan }],
  ['SpecialKey', { fg: COLORS.dark3 }],
  ['Directory', { fg: COLORS.blue }],
  ['Title', { fg: COLORS.blue, bold: true }],
  // Markdown, matching tokyonight-storm exactly (measured from the
  // colorscheme's own highlight table): teal delimiters, magenta H1, blue H2/H3,
  // orange urls, cyan rules. Treesitter's `@markup.*` groups are what a modern
  // Neovim actually uses for markdown, so both spellings are set.
  ['Delimiter', { fg: COLORS.type }],
  ['markdownH1', { fg: COLORS.magenta, bold: true }],
  ['markdownH2', { fg: COLORS.blue, bold: true }],
  ['markdownH3', { fg: COLORS.blue, bold: true }],
  ['markdownHeadingDelimiter', { fg: COLORS.type }],
  ['markdownBold', { bold: true }],
  ['markdownItalic', { italic: true }],
  ['markdownLinkText', { underline: true }],
  ['markdownUrl', { fg: COLORS.orange }],
  ['markdownListMarker', { fg: COLORS.magenta }],
  ['markdownRule', { fg: COLORS.cyan }],
  ['@markup.heading.1', { fg: COLORS.blue, bold: true }],
  ['@markup.heading.2', { fg: COLORS.blue, bold: true }],
  ['@markup.heading.3', { fg: COLORS.blue, bold: true }],
  ['@markup.strong', { bold: true }],
  ['@markup.italic', { italic: true }],
  ['@markup.link', { fg: COLORS.cyan }],
  ['@markup.link.url', { fg: COLORS.orange, underline: true }],
  ['@markup.raw', { fg: COLORS.green }],
  ['@markup.list', { fg: COLORS.magenta }],
  ['Visual', { bg: COLORS.selection }],
  ['VisualNOS', { bg: COLORS.selection }],
  ['Search', { fg: COLORS.fg, bg: COLORS.searchBg }],
  ['IncSearch', { fg: COLORS.incSearchFg, bg: COLORS.incSearchBg }],
  ['MatchParen', { bg: COLORS.lineNr, bold: true }],
  ['NonText', { fg: COLORS.dark3 }],
  // Folke's storm sets EndOfBuffer to the background: the `~` filler is a blank
  // column, exactly as in the theme.
  ['EndOfBuffer', { fg: COLORS.bg }],
  ['Folded', { fg: COLORS.dark5, bg: COLORS.bgDark }],
  ['FoldColumn', { fg: COLORS.dark5, bg: COLORS.bgDark }],
  ['SignColumn', { fg: COLORS.dark5, bg: COLORS.bgDark }],
  ['StatusLine', { fg: COLORS.fg, bg: COLORS.bgDark }],
  ['StatusLineNC', { fg: COLORS.comment, bg: COLORS.bgDark }],
  ['StatusLineTerm', { fg: COLORS.fg, bg: COLORS.bgDark }],
  ['StatusLineTermNC', { fg: COLORS.comment, bg: COLORS.bgDark }],
  ['WinSeparator', { fg: COLORS.bgDark }],
  ['VertSplit', { fg: COLORS.bgDark }],
  ['TabLine', { fg: COLORS.dark5, bg: COLORS.bgDark }],
  ['TabLineFill', { fg: COLORS.dark5, bg: COLORS.bgDark }],
  ['TabLineSel', { fg: COLORS.fg, bg: COLORS.lineNr }],
  ['ModeMsg', { fg: COLORS.fg, bold: true }],
  ['MsgArea', { fg: COLORS.fg, bg: COLORS.bgDark }],
  ['MsgSeparator', { fg: COLORS.bgDark, bg: COLORS.bgDark }],
  ['MoreMsg', { fg: COLORS.blue }],
  ['Question', { fg: COLORS.blue }],
  ['ErrorMsg', { fg: COLORS.red }],
  ['Error', { fg: COLORS.red }],
  ['WarningMsg', { fg: COLORS.yellow }],
  ['Todo', { fg: COLORS.bg, bg: COLORS.yellow }],
  ['Pmenu', { fg: COLORS.fg, bg: COLORS.bgDark }],
  ['PmenuSel', { fg: COLORS.fg, bg: COLORS.lineNr, bold: true }],
  ['PmenuSbar', { bg: COLORS.terminalBlack }],
  ['PmenuThumb', { bg: COLORS.dark5 }],
  ['DiffAdd', { bg: '#20303b' }],
  ['DiffChange', { bg: '#1f2231' }],
  ['DiffDelete', { fg: COLORS.bg, bg: '#3f2231' }],
  ['DiffText', { bg: '#394b70' }],
  ['DirectoryIcons', { fg: COLORS.blue }],
  ['Whitespace', { fg: COLORS.lineNr }],
];

// ANSI 0-15, so `:terminal` output uses the palette rather than the terminal's.
// The order is the ANSI one: 0 black, 1 red, 2 green, 3 yellow, 4 blue, 5
// magenta, 6 cyan, 7 white, then the bright variants. (Getting this off by one
// made a shell's red output render grey.)
const TERMINAL = [
  COLORS.bgFloat, COLORS.red, COLORS.green, COLORS.yellow, COLORS.blue, COLORS.magenta,
  COLORS.cyan, COLORS.fgDim, COLORS.terminalBlack, COLORS.red, COLORS.green, COLORS.yellow,
  COLORS.blue, COLORS.magenta, COLORS.cyan, COLORS.fg,
];

const specToLua = (spec) => {
  const parts = [];
  if (spec.fg) parts.push(`fg = '${spec.fg}'`);
  if (spec.bg) parts.push(`bg = '${spec.bg}'`);
  if (spec.bold) parts.push('bold = true');
  if (spec.italic) parts.push('italic = true');
  if (spec.underline) parts.push('underline = true');
  return `{ ${parts.join(', ')} }`;
};

const THEME_LUA = `
local function phedit_tokyonight()
  vim.o.background = 'dark'
  vim.o.termguicolors = true
${GROUPS.map(([name, spec]) =>
  `  vim.api.nvim_set_hl(0, '${name}', ${specToLua(spec)})`).join('\n')}
${TERMINAL.map((colour, i) => `  vim.g.terminal_color_${i} = '${colour}'`).join('\n')}
end

-- Syntax highlighting and filetype detection are off on a stock instance
-- (-u NONE), so the screen would be plain text. A colourscheme, if the user has
-- one, is applied after this and wins.
vim.cmd('syntax on')
vim.cmd('filetype plugin indent on')
if vim.g.colors_name == nil then
  phedit_tokyonight()
end
`;

module.exports = { COLORS, GROUPS, THEME_LUA };
