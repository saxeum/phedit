-- A config that hangs startup, to prove the app falls back instead of showing a
-- blank window.
vim.g.phedit_fixture = 'heavy'
vim.uv.sleep(15000)
