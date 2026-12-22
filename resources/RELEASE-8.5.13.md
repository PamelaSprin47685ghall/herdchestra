# Herdchestra 8.5.13

Snapshots now drop the diagnostic `trace` arrays carried by bash results, both
when capping new messages/tool executions and when the manager forwards
snapshots from older agents. A long turn's snapshot shrinks from several
megabytes to a few hundred kilobytes, removing the Web page stutter.
