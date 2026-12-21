import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
} from 'vscode-languageclient/node';

let client: LanguageClient | undefined;

export async function activate(context: vscode.ExtensionContext) {
  const config = vscode.workspace.getConfiguration('tenet');

  if (!config.get<boolean>('enabled', true)) {
    return;
  }

  const tenetPath = config.get<string>('path', '') || 'tenet';
  const baseRef = config.get<string>('baseRef', 'origin/main');

  const serverOptions: ServerOptions = {
    command: tenetPath,
    args: ['lsp'],
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'typescript' },
      { scheme: 'file', language: 'typescriptreact' },
    ],
    initializationOptions: {
      tenet: {
        baseRef,
        enabled: true,
      },
    },
  };

  client = new LanguageClient('tenet', 'Tenet', serverOptions, clientOptions);

  await client.start();
}

export async function deactivate() {
  await client?.stop();
  client = undefined;
}
