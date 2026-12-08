#!/usr/bin/env node
/**
 * perf-test.js - Quick performance test for different input sizes
 * Measures scan time with Path C (NLP) enabled
 */
'use strict';
const fs = require('fs'), vm = require('vm'), path = require('path');
const { performance } = require('perf_hooks');

const R = __dirname + path.sep;

// Load the engine in Node's global context
let originalLog = console.log;
console.log = console.info = console.debug = console.warn = console.error = () => {}; // silence logs during setup
global.self = global.window = global;
global.document = { title: 't' };

const FILES = [
  'lib/validator.min.js',
  'lib/compromise.min.js',
  'ph-address-db.js',
  'terms-identity.js',
  'normalizer.js',
  'patterns.js',
  'terms-medical.js',
  'terms-financial.js',
  'terms-organizations.js',
  'terms-occupations.js',
  'terms-names.js',
  'terms-names-extra.js',
  'context-attribution.js',
  'gazetteer.js',
  'organization-loader.js',
  'organization-detector-enhanced.js',
  'linguistic-detector.js',
  'validator-wrapper.js',
  'scanner.js'
];

console.log = (...a) => originalLog(a.join(' '));
console.log('[perf-test] Loading files...');

for (const f of FILES) {
  try {
    vm.runInThisContext(fs.readFileSync(R + f, 'utf8'), { filename: f });
  } catch (e) {
    console.error(`[perf-test] Error loading ${f}:`, e.message);
  }
}

console.log('[perf-test] Files loaded. Ready to scan.\n');

// Test cases
const testCases = [
  {
    name: 'Short prompt (30 words)',
    text: 'My name is John Smith and I work as a Software Engineer at Google. My email is john.smith@gmail.com.'
  },
  {
    name: 'Medium prompt (60 words)',
    text: 'Hello, I am Dr. Sarah Johnson, a cardiologist at Massachusetts General Hospital. I specialize in treatment of hypertension and heart disease. You can reach me at sarah.johnson@mgh.harvard.edu or call 617-726-2000. My SSN is 123-45-6789.'
  },
  {
    name: 'Long prompt (150 words)',
    text: `I'm Michael Chen, a Senior Financial Analyst at JPMorgan Chase. I have been working in investment banking for the past 10 years, focusing on mergers and acquisitions. My background includes expertise in valuation models, financial forecasting, and due diligence processes. I hold an MBA from Stanford Graduate School of Business. My personal details include my date of birth: 06/15/1985, and my account number 987654321. I can be reached at michael.chen@jpmorgan.com or through my mobile number 555-0123. I recently completed certification as a Chartered Financial Analyst (CFA) Level III. My colleagues know me for my analytical skills and attention to detail in complex transactions.`
  }
];

// Run tests
testCases.forEach((testCase, index) => {
  originalLog(`\n${'='.repeat(70)}`);
  originalLog(`Test ${index + 1}: ${testCase.name}`);
  originalLog(`${'='.repeat(70)}`);
  
  const wordCount = testCase.text.split(/\s+/).length;
  originalLog(`Input: ${wordCount} words, ${testCase.text.length} chars`);
  
  // Suppress logs during scanning
  console.log = () => {};
  
  // Warm up: one scan to initialize NLP model
  if (index === 0) {
    originalLog('[perf-test] Warming up NLP model...');
    const start = performance.now();
    TrustScanner.scan(testCase.text);
    const end = performance.now();
    originalLog(`[perf-test] Warm-up complete: ${(end - start).toFixed(2)}ms\n`);
  }
  
  // Run multiple times to get average
  const runs = index === 0 ? 5 : 3; // More runs for short prompts
  const times = [];
  
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const result = TrustScanner.scan(testCase.text);
    const end = performance.now();
    const duration = end - start;
    times.push(duration);
    
    // Extract findings - could be result.findings or result itself
    const findings = Array.isArray(result) ? result : (result?.findings || result?.result || []);
    const findingsLength = Array.isArray(findings) ? findings.length : 0;
    const risk = result?.risk || result?.badge || 'unknown';
    
    if (i === 0) {
      originalLog(`Run ${i + 1}: ${duration.toFixed(2)}ms - Found: ${findingsLength} issues (risk: ${risk})`);
    } else {
      originalLog(`Run ${i + 1}: ${duration.toFixed(2)}ms`);
    }
  }
  
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const min = Math.min(...times);
  const max = Math.max(...times);
  
  originalLog(`\nStats:`);
  originalLog(`  Average: ${avg.toFixed(2)}ms`);
  originalLog(`  Min: ${min.toFixed(2)}ms`);
  originalLog(`  Max: ${max.toFixed(2)}ms`);
});

originalLog(`\n${'='.repeat(70)}\n`);
