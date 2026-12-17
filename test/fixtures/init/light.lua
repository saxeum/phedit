-- A small user config for the customisation tests: an option, a mapping, a
-- colorscheme and a marker. Loaded with `-u test/fixtures/init/light.lua`.
vim.o.number = true
vim.o.relativenumber = false
vim.keymap.set('n', 'Q', ':q!<CR>', { silent = true })
vim.g.phedit_fixture = 'light'
vim.cmd('colorscheme default')
