#!/usr/bin/env node

const { execSync } = require('child_process');

/**
 * Smart build script that detects the environment and chooses the appropriate build method
 */

function detectEnvironment() {
  // Check if running in Termux
  if (process.env.PREFIX && process.env.PREFIX.includes('com.termux')) {
    return 'termux';
  }

  // Check if we're on Android (Node's process.platform is never 'android' —
  // the ANDROID_ROOT env var is the actual signal Termux/Android sets)
  if (process.env.ANDROID_ROOT) {
    return 'android';
  }

  // Check if SWC is available and working
  try {
    require('@swc/core');
    return 'standard';
  } catch (error) {
    console.log('⚠️ SWC not available, falling back to TypeScript compiler');
    return 'fallback';
  }
}

function runBuild(environment) {
  console.log(`🔧 Detected environment: ${environment}`);

  try {
    switch (environment) {
      case 'termux':
        console.log('📱 Building for Termux environment...');
        // Use webpack for Termux since TypeScript compilation hangs
        console.log(
          '🔧 Using Webpack build for Termux due to tsc compatibility issues...',
        );
        execSync('npm run prebuild:shell', { stdio: 'inherit' });
        execSync('npm run build:webpack', { stdio: 'inherit' });
        execSync('npm run postbuild', { stdio: 'inherit' });
        break;

      case 'android':
      case 'fallback':
        console.log('🐧 Building with TypeScript compiler...');
        execSync('npm run build:tsc', { stdio: 'inherit' });
        break;

      case 'standard':
      default:
        console.log('🚀 Building with Webpack + SWC...');
        execSync('npm run build:webpack', { stdio: 'inherit' });
        break;
    }

    console.log('✅ Build completed successfully!');
  } catch (error) {
    console.error('❌ Build failed:', error.message);
    process.exit(1);
  }
}

function main() {
  const environment = detectEnvironment();
  runBuild(environment);
}

if (require.main === module) {
  main();
}

module.exports = { detectEnvironment, runBuild };
