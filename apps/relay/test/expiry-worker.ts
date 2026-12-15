import { parseClientMessage } from '../src/protocol'
import { WalletEvents as Wallet } from '../src/wallet-events'

export { Account, BackupTag, default } from '../src/index'

export class WalletEvents extends Wallet {
  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const handling = super.webSocketMessage(socket, data)

    if (typeof data !== 'string' || parseClientMessage(data)?.type !== 'post') return handling

    // Let the queued post start its session check. The account's RPC can't answer in this turn.
    await Promise.resolve()
    await Promise.all([handling, this.alarm()])
  }
}
