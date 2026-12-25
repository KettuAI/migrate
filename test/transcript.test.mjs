import test from 'node:test'
import assert from 'node:assert/strict'
import { typedText } from '../dist/lib.mjs'

test('typedText keeps only what the user typed', () => {
  assert.equal(typedText('  fix the login test '), 'fix the login test')
  assert.equal(
    typedText(
      '# AGENTS.md instructions for /code/app\n\n<INSTRUCTIONS>\nUse tabs.\n</INSTRUCTIONS>\n<environment_context>\n  <cwd>/code/app</cwd>\n</environment_context>',
    ),
    '',
  )
  assert.equal(
    typedText('<system-reminder>\nToday is Friday.\n</system-reminder>\n\nWhat is next?'),
    'What is next?',
  )
  assert.equal(typedText('<task-notification>\n<task-id>b1</task-id>\n</task-notification>'), '')
  assert.equal(typedText('<local-command-stdout>Set model</local-command-stdout>'), '')
  assert.equal(typedText('[Request interrupted by user for tool use]'), '')
  assert.equal(
    typedText(
      '<command-name>/review</command-name>\n  <command-message>review</command-message>\n  <command-args>src only</command-args>',
    ),
    '/review src only',
  )
})

test('typedText leaves markup and headings of the user alone', () => {
  for (const text of ['<div>Why is this red?</div>', '# Plan\n\n1. Read it', '<Skill /> renders twice']) {
    assert.equal(typedText(text), text)
  }
})
