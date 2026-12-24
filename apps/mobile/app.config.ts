import type { ExpoConfig } from 'expo/config';

const config: ExpoConfig = {
  name: 'NorthKeep',
  slug: 'northkeep',
  owner: 'j_silva',
  version: '0.35.0',
  // Brand app icon (master 1024x1024 from brand/northkeep-icon-1024.png). Expo
  // generates every platform size from this at build; the top-level `icon` is
  // what iOS uses (no separate ios.icon needed on SDK 57). RGB, no alpha, so the
  // App Store's "no transparency in the marketing icon" rule is satisfied.
  icon: './assets/icon.png',
  scheme: 'northkeep',
  // 'default' so the open iPhone Duo and iPad windows are not letterboxed.
  orientation: 'default',
  userInterfaceStyle: 'dark',
  ios: {
    bundleIdentifier: 'com.silvapeak.northkeep',
    supportsTablet: false,
    // Explicit build number: autoIncrement can't write back into a dynamic
    // app.config.ts (EAS only auto-bumps a static app.json), so bump this by hand
    // each TestFlight upload (2, 3, ...) or switch eas.json to appVersionSource:
    // "remote" later to have EAS track it.
    buildNumber: '47',
    infoPlist: {
      // Export compliance (US EAR). NorthKeep is publicly available open-source
      // software (AGPL, github.com/jay-silva/northkeep) that uses only standard,
      // published cryptographic algorithms via libsodium (XChaCha20-Poly1305,
      // Argon2id, BLAKE2b). It rests on the publicly-available / open-source
      // exemption, so false = no per-submission compliance document is required.
      // That basis is supported by the one-time BIS + NSA source-URL notification
      // (EAR 742.15(b)); confirm with export counsel before the PUBLIC App Store
      // release. Fine as-is for TestFlight testing.
      ITSAppUsesNonExemptEncryption: false,
      NSCameraUsageDescription:
        'NorthKeep uses the camera only to scan the link code shown by NorthKeep on your computer. No photos are taken or stored.',
      NSFaceIDUsageDescription:
        'NorthKeep can use Face ID to unlock your vault with a key that never leaves this device.',
    },
  },
  android: {
    package: 'com.silvapeak.northkeep',
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      backgroundColor: '#ffffff',
    },
  },
  plugins: [
    'expo-router',
    [
      'expo-splash-screen',
      {
        image: './assets/splash-icon.png',
        backgroundColor: '#ffffff',
        imageWidth: 200,
      },
    ],
    // enableSceneSupport adopts the UIKit scene lifecycle (scene manifest in
    // Info.plist, startup in Expo's scene delegate). iOS 27 kills an app at
    // launch without it. SDK 58 templates include it, so drop the flag there.
    ['expo-build-properties', { ios: { enableSceneSupport: true } }],
    [
      'expo-secure-store',
      {
        faceIDPermission:
          'NorthKeep can use Face ID to unlock your vault with a key that never leaves this device.',
      },
    ],
    [
      'expo-camera',
      {
        cameraPermission:
          'NorthKeep uses the camera only to scan the link code shown by NorthKeep on your computer. No photos are taken or stored.',
      },
    ],
    [
      'expo-local-authentication',
      {
        faceIDPermission:
          'NorthKeep can use Face ID to unlock your vault with a key that never leaves this device.',
      },
    ],
    'expo-sqlite',
    'react-native-libsodium',
    'react-native-quick-crypto',
  ],
  extra: {
    eas: {
      projectId: '2da41269-7bcd-454f-9173-9116342a0632',
    },
  },
};

export default config;
