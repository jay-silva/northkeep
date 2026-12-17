import type { ExpoConfig } from 'expo/config';

const config: ExpoConfig = {
  name: 'NorthKeep',
  slug: 'northkeep',
  owner: 'j_silva',
  version: '0.34.0',
  icon: './assets/icon.png',
  scheme: 'northkeep',
  orientation: 'default',
  userInterfaceStyle: 'dark',
  ios: {
    bundleIdentifier: 'com.silvapeak.northkeep',
    supportsTablet: false,
    buildNumber: '46',
    infoPlist: {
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
