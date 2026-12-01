# Rex config

`init.lua` loads `defaults-off.lua` first, then `keybindings.lua`.

- `defaults-off.lua` unbinds every default shortcut of the Rex client. Don't
  edit it to reuse a key. Bind the key again in `keybindings.lua`, which loads
  afterwards and so wins over the unbind.
- `keybindings.lua` holds all of our own bindings.
