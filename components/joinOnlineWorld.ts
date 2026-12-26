import { loadOnlineGame } from "@/components/gameBundle";
import type { NetworkSession } from "@/lib/net/NetworkSession";
import { requestJoinTicket, type OnlineWorld } from "@/lib/online/onlineClient";

/**
 * Ticket → socket → replica sync: resolves to a session that is ready to play.
 * The account profile's id rides the ticket, so the roster shows that profile's
 * name and skin. A failure's message is for the player.
 */
export async function joinOnlineWorld(world: OnlineWorld, profileId: string, onDimension: () => void): Promise<NetworkSession> {
  // Before the ticket, which expires a minute after it is minted.
  const { connectNetworkSession } = await loadOnlineGame();
  // No sign-in check first: this is only reachable from account mode, and an
  // expired session just fails to get a ticket.
  const grant = await requestJoinTicket(world.id, profileId);
  if (!grant) throw new Error("could not get a join ticket — are you still signed in, and is the game server configured?");
  return connectNetworkSession(
    grant.gameServerUrl,
    grant.ticket,
    { onDimension },
    {
      // A dropped connection needs a new ticket for each retry: the first one is
      // useless a minute after it was minted.
      reconnect: async () => {
        const next = await requestJoinTicket(world.id, profileId);
        return next ? { url: next.gameServerUrl, ticket: next.ticket } : null;
      }
    }
  );
}
