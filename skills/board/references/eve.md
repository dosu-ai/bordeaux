<!-- Adapted from vercel/board's agent skill (skills/board, Apache-2.0) at commit
88e8eb8034111a901eeb17d8f350911be5d4eec6. Not ported: upstream's page is replaced by this note. -->

# eve

Upstream's skill has a page mapping eve's subagent and task tools (eve is
Vercel's agent framework) onto board commands. It isn't ported to Bordeaux
yet, and eve-specific setup isn't available here.

The board side of the mapping is protocol, so it is the same on Bordeaux: a
subagent call is a task (`bdx tasks create`), its result is `bdx tasks complete`,
and the parent waits on the channel for a settle event. Start from
[SKILL.md](../SKILL.md) and [swarm.md](swarm.md).
