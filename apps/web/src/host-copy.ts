import { devicePhrase, ollamaAltCommand, ollamaInstallCommand, ollamaStartCommand } from '@northkeep/core';

export interface HostCopy {
  device: string;
  deviceTitle: string;
  ollamaStart: string;
  ollamaAlt: string | null;
  ollamaInstall: string | null;
  ollamaLabel: string;
  providerKeyNote: string;
}

function titleDevice(platform: NodeJS.Platform): string {
  const device = devicePhrase(platform);
  return device.charAt(0).toUpperCase() + device.slice(1);
}

export function localModelLabel(platform: NodeJS.Platform, model: string): string {
  return titleDevice(platform) + ': ' + model;
}

export function hostStatus(platform: NodeJS.Platform): {
  ollama_start: string;
  ollama_alt: string | null;
  ollama_install: string | null;
  ollama_label: string;
  provider_key_note: string;
} {
  const copy = hostCopy(platform);
  return {
    ollama_start: copy.ollamaStart,
    ollama_alt: copy.ollamaAlt,
    ollama_install: copy.ollamaInstall,
    ollama_label: copy.ollamaLabel,
    provider_key_note: copy.providerKeyNote,
  };
}

export function hostCopy(platform: NodeJS.Platform): HostCopy {
  const device = devicePhrase(platform);
  const deviceTitle = titleDevice(platform);
  const providerKeyNote = platform === 'darwin'
    ? 'Your key goes straight to the macOS Keychain; never written to files or shown again.'
    : 'API keys are not saved on this computer. NorthKeep does not write them to files.';
  return {
    device,
    deviceTitle,
    ollamaStart: ollamaStartCommand(platform),
    ollamaAlt: ollamaAltCommand(platform),
    ollamaInstall: ollamaInstallCommand(platform),
    ollamaLabel: deviceTitle + ': Ollama',
    providerKeyNote,
  };
}
