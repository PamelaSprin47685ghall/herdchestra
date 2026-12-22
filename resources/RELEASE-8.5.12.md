# Herdchestra 8.5.12

The Web Workbench manager now resolves a desktop display when spawned from a
tty/tmux environment without DISPLAY, so the system tray icon appears again;
tmux-launched omp sessions inherit that display as well.

Snapshots no longer carry the unused TUI surface document, displayGroups, or
raw host model records, and the manager compacts snapshots from older agents
before forwarding. This cuts a multi-megabyte snapshot down to the transcript
payload and removes the page stutter.
