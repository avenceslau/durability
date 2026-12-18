/**
 * Tenet Client
 *
 * Manages communication with the Tenet LSP server process.
 * Uses JSON-RPC over stdio to communicate with the Tenet binary.
 */

import { spawn, ChildProcess, execSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

export interface TenetDiagnostic {
  start: number;
  length: number;
  message: string;
  severity: 'error' | 'warning' | 'info';
}

export interface TenetClientOptions {
  projectDir: string;
  baseRef: string;
  tenetPath?: string;
  timeout: number;
  logger: (msg: string) => void;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

export class TenetClient {
  private process: ChildProcess | null = null;
  private requestId = 0;
  private pendingRequests: Map<number, PendingRequest> = new Map();
  private buffer = '';
  private contentLength = -1;
  private initialized = false;
  private projectDir: string;
  private baseRef: string;
  private timeout: number;
  private logger: (msg: string) => void;
  private openFiles: Set<string> = new Set();
  private diagnosticsCache: Map<string, TenetDiagnostic[]> = new Map();
  private fileContents: Map<string, string> = new Map();

  constructor(options: TenetClientOptions) {
    this.projectDir = options.projectDir;
    this.baseRef = options.baseRef;
    this.timeout = options.timeout;
    this.logger = options.logger;

    const tenetPath = options.tenetPath || this.findTenetBinary();
    if (!tenetPath) {
      throw new Error(
        'Could not find tenet binary. Install tenet or specify tenetPath in plugin config.'
      );
    }

    this.startProcess(tenetPath);
  }

  private findTenetBinary(): string | null {
    // 1. Check if tenet is in PATH
    try {
      const result = execSync('which tenet', { encoding: 'utf-8' }).trim();
      if (result && fs.existsSync(result)) {
        this.logger(`Found tenet in PATH: ${result}`);
        return result;
      }
    } catch {
      // Not in PATH
    }

    // 2. Check common installation locations
    const commonPaths = [
      path.join(this.projectDir, 'node_modules', '.bin', 'tenet'),
      path.join(this.projectDir, 'target', 'release', 'tenet'),
      path.join(this.projectDir, 'target', 'debug', 'tenet'),
      '/usr/local/bin/tenet',
      path.join(process.env.HOME || '', '.cargo', 'bin', 'tenet'),
    ];

    for (const p of commonPaths) {
      if (fs.existsSync(p)) {
        this.logger(`Found tenet at: ${p}`);
        return p;
      }
    }

    // 3. Try cargo install location
    try {
      const cargoHome =
        process.env.CARGO_HOME || path.join(process.env.HOME || '', '.cargo');
      const cargoBin = path.join(cargoHome, 'bin', 'tenet');
      if (fs.existsSync(cargoBin)) {
        this.logger(`Found tenet in cargo bin: ${cargoBin}`);
        return cargoBin;
      }
    } catch {
      // Cargo not installed
    }

    return null;
  }

  private startProcess(tenetPath: string): void {
    this.logger(`Starting tenet LSP: ${tenetPath} lsp`);

    this.process = spawn(tenetPath, ['lsp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.projectDir,
      env: {
        ...process.env,
        // Enable debug logging if TENET_DEBUG is set
        RUST_LOG: process.env.TENET_DEBUG ? 'tenet=debug' : undefined,
      },
    });

    this.process.stdout?.on('data', (data: Buffer) => {
      this.handleData(data.toString());
    });

    this.process.stderr?.on('data', (data: Buffer) => {
      this.logger(`stderr: ${data.toString()}`);
    });

    this.process.on('error', (error) => {
      this.logger(`Process error: ${error.message}`);
    });

    this.process.on('exit', (code, signal) => {
      this.logger(`Process exited: code=${code}, signal=${signal}`);
      this.process = null;
    });

    // Initialize the LSP connection
    this.initialize();
  }

  private handleData(data: string): void {
    this.buffer += data;

    while (true) {
      if (this.contentLength === -1) {
        // Looking for headers
        const headerEnd = this.buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          return; // Need more data
        }

        const headers = this.buffer.substring(0, headerEnd);
        const contentLengthMatch = headers.match(/Content-Length: (\d+)/i);
        if (!contentLengthMatch) {
          this.logger(`Invalid headers: ${headers}`);
          this.buffer = this.buffer.substring(headerEnd + 4);
          continue;
        }

        this.contentLength = parseInt(contentLengthMatch[1], 10);
        this.buffer = this.buffer.substring(headerEnd + 4);
      }

      if (this.buffer.length < this.contentLength) {
        return; // Need more data
      }

      const content = this.buffer.substring(0, this.contentLength);
      this.buffer = this.buffer.substring(this.contentLength);
      this.contentLength = -1;

      try {
        const message = JSON.parse(content);
        this.handleMessage(message);
      } catch (error) {
        this.logger(`Failed to parse message: ${error}`);
      }
    }
  }

  private handleMessage(message: JsonRpcResponse | JsonRpcNotification): void {
    if ('id' in message && message.id !== undefined) {
      // Response to a request
      const pending = this.pendingRequests.get(message.id);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(message.id);

        if (message.error) {
          pending.reject(new Error(message.error.message));
        } else {
          pending.resolve(message.result);
        }
      }
    } else if ('method' in message) {
      // Notification from server
      this.handleNotification(message as JsonRpcNotification);
    }
  }

  private handleNotification(notification: JsonRpcNotification): void {
    if (notification.method === 'textDocument/publishDiagnostics') {
      const params = notification.params as {
        uri: string;
        diagnostics: Array<{
          range: {
            start: { line: number; character: number };
            end: { line: number; character: number };
          };
          message: string;
          severity?: number;
          source?: string;
        }>;
      };

      // Convert URI to file path
      const filePath = params.uri.replace('file://', '');

      // Convert LSP diagnostics to our format
      const content = this.fileContents.get(filePath) || '';
      const diagnostics: TenetDiagnostic[] = params.diagnostics
        .filter((d) => d.source === 'tenet')
        .map((d) => {
          const start = this.positionToOffset(
            content,
            d.range.start.line,
            d.range.start.character
          );
          const end = this.positionToOffset(
            content,
            d.range.end.line,
            d.range.end.character
          );

          return {
            start,
            length: end - start,
            message: d.message,
            severity:
              d.severity === 1
                ? 'error'
                : d.severity === 2
                  ? 'warning'
                  : 'info',
          };
        });

      this.diagnosticsCache.set(filePath, diagnostics);
      this.logger(`Received ${diagnostics.length} diagnostics for ${filePath}`);
    }
  }

  private positionToOffset(
    content: string,
    line: number,
    character: number
  ): number {
    const lines = content.split('\n');
    let offset = 0;
    for (let i = 0; i < line && i < lines.length; i++) {
      offset += lines[i].length + 1; // +1 for newline
    }
    return offset + character;
  }

  private sendMessage(message: JsonRpcRequest | JsonRpcNotification): void {
    if (!this.process?.stdin) {
      throw new Error('Process not running');
    }

    const content = JSON.stringify(message);
    const header = `Content-Length: ${Buffer.byteLength(content)}\r\n\r\n`;

    this.process.stdin.write(header + content);
  }

  private async sendRequest(
    method: string,
    params?: unknown
  ): Promise<unknown> {
    const id = ++this.requestId;
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request ${method} timed out`));
      }, this.timeout);

      this.pendingRequests.set(id, { resolve, reject, timeout });
      this.sendMessage(request);
    });
  }

  private sendNotification(method: string, params?: unknown): void {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params,
    };
    this.sendMessage(notification);
  }

  private async initialize(): Promise<void> {
    try {
      await this.sendRequest('initialize', {
        processId: process.pid,
        rootUri: `file://${this.projectDir}`,
        capabilities: {
          textDocument: {
            synchronization: {
              dynamicRegistration: false,
              willSave: false,
              willSaveWaitUntil: false,
              didSave: true,
            },
            publishDiagnostics: {
              relatedInformation: false,
            },
          },
        },
        initializationOptions: {
          baseRef: this.baseRef,
        },
      });

      this.sendNotification('initialized', {});
      this.initialized = true;
      this.logger('LSP initialized successfully');
    } catch (error) {
      this.logger(`Failed to initialize LSP: ${error}`);
    }
  }

  /**
   * Get diagnostics for a file.
   * Opens the file with the LSP if not already open.
   */
  getDiagnostics(fileName: string): TenetDiagnostic[] {
    if (!this.initialized || !this.process) {
      return [];
    }

    // Read file content
    let content: string;
    try {
      content = fs.readFileSync(fileName, 'utf-8');
    } catch {
      return [];
    }

    // Track file content for offset calculation
    this.fileContents.set(fileName, content);

    // Open file if not already open
    if (!this.openFiles.has(fileName)) {
      this.openFile(fileName, content);
    } else {
      // Update file content
      this.updateFile(fileName, content);
    }

    // Return cached diagnostics (will be updated via notification)
    return this.diagnosticsCache.get(fileName) || [];
  }

  private openFile(fileName: string, content: string): void {
    const uri = `file://${fileName}`;

    this.sendNotification('textDocument/didOpen', {
      textDocument: {
        uri,
        languageId: fileName.endsWith('.tsx')
          ? 'typescriptreact'
          : 'typescript',
        version: 1,
        text: content,
      },
    });

    this.openFiles.add(fileName);
    this.logger(`Opened file: ${fileName}`);
  }

  private updateFile(fileName: string, content: string): void {
    const uri = `file://${fileName}`;

    this.sendNotification('textDocument/didChange', {
      textDocument: {
        uri,
        version: Date.now(), // Use timestamp as version
      },
      contentChanges: [{ text: content }],
    });

    this.logger(`Updated file: ${fileName}`);
  }

  /**
   * Close a file with the LSP.
   */
  closeFile(fileName: string): void {
    if (!this.openFiles.has(fileName)) {
      return;
    }

    const uri = `file://${fileName}`;

    this.sendNotification('textDocument/didClose', {
      textDocument: { uri },
    });

    this.openFiles.delete(fileName);
    this.diagnosticsCache.delete(fileName);
    this.fileContents.delete(fileName);
    this.logger(`Closed file: ${fileName}`);
  }

  /**
   * Clean up resources.
   */
  dispose(): void {
    this.logger('Disposing Tenet client');

    // Close all open files
    for (const fileName of this.openFiles) {
      this.closeFile(fileName);
    }

    // Send shutdown request
    if (this.initialized && this.process) {
      try {
        this.sendRequest('shutdown', null).then(() => {
          this.sendNotification('exit', null);
        });
      } catch {
        // Ignore errors during shutdown
      }
    }

    // Kill process
    if (this.process) {
      this.process.kill();
      this.process = null;
    }

    // Clear pending requests
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Client disposed'));
    }
    this.pendingRequests.clear();
  }
}
