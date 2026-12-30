#!/usr/bin/env node

const { execSync } = require('child_process');

console.log('🔍 Testing IP Detection Methods...\n');

// Method 1: ifconfig (Termux-friendly)
console.log('📡 Method 1: ifconfig');
try {
  const ip1 = execSync(
    "ifconfig | grep 'inet ' | grep -v '127.0.0.1' | head -n1 | awk '{print $2}'",
    {
      encoding: 'utf8',
      timeout: 5000,
    },
  ).trim();
  console.log(`   Result: "${ip1}"`);
  console.log(`   Valid IP: ${/^\d+\.\d+\.\d+\.\d+$/.test(ip1)}`);
} catch (error) {
  console.log(`   Error: ${error.message}`);
}

console.log();

// Method 2: ip route (Linux)
console.log('📡 Method 2: ip route');
try {
  const routeOutput = execSync('ip route get 8.8.8.8', {
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
  console.log(`   Raw output: "${routeOutput}"`);

  const srcMatch = routeOutput.match(/src\s+(\d+\.\d+\.\d+\.\d+)/);
  const ip2 = srcMatch && srcMatch[1] ? srcMatch[1] : '';
  console.log(`   Extracted IP: "${ip2}"`);
  console.log(`   Valid IP: ${/^\d+\.\d+\.\d+\.\d+$/.test(ip2)}`);
} catch (error) {
  console.log(`   Error: ${error.message}`);
}

console.log();

// Method 3: hostname -I (Traditional)
console.log('📡 Method 3: hostname -I');
try {
  const ip3 = execSync("hostname -I | awk '{print $1}'", {
    encoding: 'utf8',
    timeout: 5000,
  }).trim();
  console.log(`   Result: "${ip3}"`);
  console.log(`   Valid IP: ${/^\d+\.\d+\.\d+\.\d+$/.test(ip3)}`);
} catch (error) {
  console.log(`   Error: ${error.message}`);
}

console.log('\n✅ IP Detection Test Complete');
