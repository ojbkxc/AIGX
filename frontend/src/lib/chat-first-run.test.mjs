import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatModelIssue, insertSuggestion } from './chat-first-run.ts';

test('model list failure, no provisioned model, and a retained successful list are distinct', () => {
  assert.equal(chatModelIssue(true, false, 0), null);
  assert.equal(chatModelIssue(false, true, 0), 'failed');
  assert.equal(chatModelIssue(false, false, 0), 'empty');
  assert.equal(chatModelIssue(false, true, 2), null);
});

test('an example is a draft and does not erase a message already being composed', () => {
  assert.equal(insertSuggestion('', 'Help me outline a plan'), 'Help me outline a plan');
  assert.equal(insertSuggestion('My draft', 'An example'), 'My draft\n\nAn example');
  assert.equal(insertSuggestion('My draft\n\nAn example', 'An example'), 'My draft\n\nAn example');
  assert.equal(insertSuggestion('My draft', ' '), 'My draft');
});
