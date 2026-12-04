import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findTests, hasMain, MAIN, pickTarget, targetFields, testsIn } from '../src/runTarget.ts';

const JUNIT4 = `package edu.unl.raikes.db;

import static org.junit.Assert.*;
import org.junit.Before;
import org.junit.Test;

/**
 * Tests for the index. This class has a @Test in its comment.
 */
public class IndexTests {
  @Before
  public void setUp() { }

  // Tests for the comparator
  @Test
  public void sortsByScore() {
    String s = "@Test public void notATest()";
  }

  @Test(expected = IllegalArgumentException.class)
  public void rejectsNull() throws Exception { }

  public void helper() { }
}
`;

const JUNIT5 = `package music;
import org.junit.jupiter.api.*;
class SongTest {
  @Test
  @DisplayName("hits first")
  void hitsFirst() { }
  @org.junit.jupiter.api.Test void quietLast() { }
  @TestFactory Object dynamic() { return null; }
}
`;

test('testsIn finds JUnit 4 tests, skipping comments, strings and helpers', () => {
  assert.deepEqual(testsIn(JUNIT4, null), [
    { cls: 'edu.unl.raikes.db.IndexTests', method: 'sortsByScore', path: null },
    { cls: 'edu.unl.raikes.db.IndexTests', method: 'rejectsNull', path: null },
  ]);
});

test('testsIn finds JUnit 5 tests with other annotations and package-private classes', () => {
  assert.deepEqual(
    testsIn(JUNIT5, 'music/SongTest.java').map((t) => t.method),
    ['hitsFirst', 'quietLast'],
  );
  assert.equal(testsIn(JUNIT5, null)[0].cls, 'music.SongTest');
  assert.deepEqual(testsIn('public class A { public static void main(String[] a) {} }', null), []);
});

test('findTests lists the main file first, then other files by path', () => {
  const app = 'package music; public class App { public static void main(String[] a) {} }';
  const project = {
    mainPath: 'music/App.java',
    files: [
      { path: 'music/SongTest.java', code: JUNIT5 },
      { path: 'edu/unl/raikes/db/IndexTests.java', code: JUNIT4 },
    ],
  };
  assert.deepEqual(
    findTests(app, project).map((t) => t.method),
    ['sortsByScore', 'rejectsNull', 'hitsFirst', 'quietLast'],
  );
});

test('pickTarget keeps a saved choice that still exists, else main, else the first test', () => {
  const tests = testsIn(JUNIT4, null);
  const main = 'class A { public static void main(String[] a) {} }';
  assert.equal(pickTarget(null, main, tests), MAIN);
  assert.equal(pickTarget('edu.unl.raikes.db.IndexTests#rejectsNull', main, tests), 'edu.unl.raikes.db.IndexTests#rejectsNull');
  assert.equal(pickTarget('edu.unl.raikes.db.IndexTests#gone', main, tests), MAIN);
  assert.equal(pickTarget(null, JUNIT4, tests), 'edu.unl.raikes.db.IndexTests#sortsByScore');
  assert.equal(pickTarget(MAIN, JUNIT4, tests), 'edu.unl.raikes.db.IndexTests#sortsByScore', 'no main any more');
  assert.equal(hasMain('// void main(\nclass A {}'), false);
});

test('targetFields names the test for the server, nothing for main', () => {
  assert.deepEqual(targetFields(MAIN), {});
  assert.deepEqual(targetFields('music.SongTest#hitsFirst'), { runClass: 'music.SongTest', runMethod: 'hitsFirst' });
});
