import { signal } from '@preact/signals'
import { readBackupHeader, readEncryptedBackupText } from '@saffron/miniscript'
import { onSessionEnd } from '../../account/session'
import type { BackupText } from '../components/open-backup'
import { errorMessage } from '../error-message'

// The backup file picked on the start page or in the bar's menu, which the shell opens in the
// page's place, or why it can't be read.
export const pickedBackup = signal<BackupText | null>(null)
export const backupProblem = signal<string | null>(null)
let selection = 0

// Its header has to read before a key is asked for.
export async function pickBackup(file: File): Promise<void> {
  dropPickedBackup()
  const picked = selection

  try {
    const contents = await file.text()

    if (selection !== picked) return

    readBackupHeader(readEncryptedBackupText(contents))
    pickedBackup.value = { name: file.name, contents }
  } catch (caught) {
    if (selection === picked) backupProblem.value = errorMessage(caught)
  }
}

export function dropPickedBackup(): void {
  selection += 1
  pickedBackup.value = null
  backupProblem.value = null
}

// The file was picked by the account signed in then, so the next one on the tab doesn't find it.
onSessionEnd(dropPickedBackup)
