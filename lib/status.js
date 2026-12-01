// What one server's latest answer means. Shared by the server, which fills numbers into the page, and the page's script.

/** The status light, its label, and whether the count can be trusted and added up. */
export function statusOf(now) {
  if (!now || now.players === undefined) return { led: 'unknown', text: 'NO SIGNAL', counted: false };
  if (now.unsure) return { led: 'unsure', text: 'TRACING', counted: now.online };
  if (!now.ok) return { led: 'unknown', text: 'NO SIGNAL', counted: false };
  if (now.online && now.emptySince) return { led: 'assumed', text: 'ASSUMED OFFLINE', counted: true };
  return now.online ? { led: 'good', text: 'ONLINE', counted: true } : { led: 'critical', text: 'OFFLINE', counted: false };
}

export const counted = (now) => Boolean(statusOf(now).counted);

/** Its own page says online, but it lost everyone at once. Its count of 0 is still a real reading. */
export const assumedOffline = (now) => statusOf(now).led === 'assumed';

/** "3 of 4 servers online, 1 assumed offline" */
export function onlineNote(servers) {
  const assumed = servers.filter((server) => assumedOffline(server.now)).length;
  const online = servers.filter((server) => counted(server.now)).length - assumed;
  return `${online} of ${servers.length} servers online${assumed ? `, ${assumed} assumed offline` : ''}`;
}
