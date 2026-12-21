/**
 * Tenet TypeScript Language Service Plugin
 *
 * This plugin integrates Tenet's backwards compatibility checking directly into
 * TypeScript's language service, providing real-time diagnostics in editors that
 * use tsserver (VS Code, Vim, Neovim, etc.).
 *
 * Usage:
 * Add to tsconfig.json:
 * {
 *   "compilerOptions": {
 *     "plugins": [{ "name": "tenet-ts-plugin" }]
 *   }
 * }
 */

import type * as tslib from 'typescript/lib/tsserverlibrary';
import { TenetClient } from './client';

interface TenetPluginConfig {
  /** Git reference to compare against (default: "origin/main") */
  baseRef?: string;
  /** Whether to enable the plugin (default: true) */
  enabled?: boolean;
  /** Path to tenet binary (default: auto-detect) */
  tenetPath?: string;
  /** Timeout in milliseconds for tenet requests (default: 5000) */
  timeout?: number;
}

function init(modules: {
  typescript: typeof tslib;
}): tslib.server.PluginModule {
  const ts = modules.typescript;

  function create(info: tslib.server.PluginCreateInfo): tslib.LanguageService {
    const logger = info.project.projectService.logger;
    const config: TenetPluginConfig = info.config || {};

    logger.info(`[tenet] Initializing Tenet TypeScript plugin`);
    logger.info(`[tenet] Config: ${JSON.stringify(config)}`);

    // Check if plugin is disabled
    if (config.enabled === false) {
      logger.info(`[tenet] Plugin is disabled`);
      return info.languageService;
    }

    // Get project root directory
    const projectDir = info.project.getCurrentDirectory();
    logger.info(`[tenet] Project directory: ${projectDir}`);

    // Create Tenet client
    let client: TenetClient | null = null;
    try {
      client = new TenetClient({
        projectDir,
        baseRef: config.baseRef || 'origin/main',
        tenetPath: config.tenetPath,
        timeout: config.timeout || 5000,
        logger: (msg) => logger.info(`[tenet] ${msg}`),
      });
      logger.info(`[tenet] Client initialized successfully`);
    } catch (error) {
      logger.info(`[tenet] Failed to initialize client: ${error}`);
      return info.languageService;
    }

    // Proxy the language service
    const proxy: tslib.LanguageService = Object.create(null);

    for (const k of Object.keys(info.languageService) as Array<
      keyof tslib.LanguageService
    >) {
      const x = info.languageService[k];
      // @ts-expect-error - we're creating a proxy
      proxy[k] = typeof x === 'function' ? x.bind(info.languageService) : x;
    }

    // Override getSemanticDiagnostics to add Tenet diagnostics
    proxy.getSemanticDiagnostics = (fileName: string): tslib.Diagnostic[] => {
      const prior = info.languageService.getSemanticDiagnostics(fileName);

      // Only check TypeScript files
      if (!fileName.endsWith('.ts') && !fileName.endsWith('.tsx')) {
        return prior;
      }

      // Skip node_modules and .d.ts files
      if (fileName.includes('node_modules') || fileName.endsWith('.d.ts')) {
        return prior;
      }

      try {
        const tenetDiagnostics = client?.getDiagnostics(fileName) || [];

        if (tenetDiagnostics.length > 0) {
          logger.info(
            `[tenet] Found ${tenetDiagnostics.length} breaking changes in ${fileName}`
          );
        }

        // Convert Tenet diagnostics to TypeScript diagnostics
        const sourceFile = info.languageService
          .getProgram()
          ?.getSourceFile(fileName);
        if (!sourceFile) {
          return prior;
        }

        const tsDiagnostics: tslib.Diagnostic[] = tenetDiagnostics.map(
          (diag) => ({
            file: sourceFile,
            start: diag.start,
            length: diag.length,
            messageText: diag.message,
            category: ts.DiagnosticCategory.Error,
            code: 90001, // Custom error code for Tenet
            source: 'tenet',
          })
        );

        return [...prior, ...tsDiagnostics];
      } catch (error) {
        logger.info(`[tenet] Error getting diagnostics: ${error}`);
        return prior;
      }
    };

    // Clean up on dispose
    const originalDispose = proxy.dispose;
    proxy.dispose = () => {
      logger.info(`[tenet] Disposing Tenet client`);
      client?.dispose();
      if (originalDispose) {
        originalDispose.call(info.languageService);
      }
    };

    return proxy;
  }

  function getExternalFiles(
    _project: tslib.server.ConfiguredProject
  ): string[] {
    return [];
  }

  function onConfigurationChanged(config: TenetPluginConfig): void {
    // Configuration changes are handled by recreating the plugin
    // This is triggered by tsserver when tsconfig.json changes
  }

  return {
    create,
    getExternalFiles,
    onConfigurationChanged,
  };
}

export = init;
