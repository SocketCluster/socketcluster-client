const assert = require('assert');
const socketClusterServer = require('socketcluster-server');
const AGAction = require('socketcluster-server/action');
const socketClusterClient = require('../');
const WebSocket = require('ws');

// Add to the global scope like in browser.
// Simple in-memory localStorage implementation for testing
const storage = {};
global.localStorage = {
  setItem: (key, value) => {
    storage[key] = String(value);
  },
  getItem: (key) => {
    return storage[key] || null;
  },
  removeItem: (key) => {
    delete storage[key];
  },
  clear: () => {
    for (let key in storage) {
      delete storage[key];
    }
  }
};

const PORT_NUMBER = 8175;

let clientOptions;
let serverOptions;

let allowedUsers = {
  bob: true,
  kate: true,
  alice: true
};

let server, client;
let validSignedAuthTokenBob = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VybmFtZSI6ImJvYiIsImV4cCI6MzE2Mzc1ODk3ODIxNTQ4NywiaWF0IjoxNTAyNzQ3NzQ2fQ.GLf_jqi_qUSCRahxe2D2I9kD8iVIs0d4xTbiZMRiQq4';
let validSignedAuthTokenKate = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VybmFtZSI6ImthdGUiLCJleHAiOjMxNjM3NTg5NzgyMTU0ODcsImlhdCI6MTUwMjc0Nzc5NX0.Yfb63XvDt9Wk0wHSDJ3t7Qb1F0oUVUaM5_JKxIE2kyw';
let invalidSignedAuthToken = 'fakebGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fakec2VybmFtZSI6ImJvYiIsImlhdCI6MTUwMjYyNTIxMywiZXhwIjoxNTAyNzExNjEzfQ.fakemYcOOjM9bzmS4UYRvlWSk_lm3WGHvclmFjLbyOk';

let authTokenName = 'socketcluster.authToken';

const TOKEN_EXPIRY_IN_SECONDS = 60 * 60 * 24 * 366 * 5000;

function wait(duration) {
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve();
    }, duration);
  });
};

function connectionHandler(socket) {
  async function handleLogin() {
    let rpc = await socket.procedure('login').once();
    if (allowedUsers[rpc.data.username]) {
      rpc.data.exp = Math.round(Date.now() / 1000) + TOKEN_EXPIRY_IN_SECONDS;
      socket.setAuthToken(rpc.data);
      rpc.end();
    } else {
      let err = new Error('Failed to login');
      err.name = 'FailedLoginError';
      rpc.error(err);
    }
  }
  handleLogin();

  async function handleSetAuthKey() {
    let rpc = await socket.procedure('setAuthKey').once();
    server.signatureKey = rpc.data;
    server.verificationKey = rpc.data;
    rpc.end();
  }
  handleSetAuthKey();

  async function handlePerformTask() {
    for await (let rpc of socket.procedure('performTask')) {
      setTimeout(function () {
        rpc.end();
      }, 1000);
    }
  }
  handlePerformTask();
};

// A server which can send responses that socketcluster-server never would.
async function startFakeServer(handleRequest) {
  let fakeServer = new WebSocket.Server({host: '127.0.0.1', port: 0});
  let requests = [];
  let connections = [];
  fakeServer.on('connection', (socket, request) => {
    connections.push(request);
    socket.on('message', (message) => {
      if (!message.length) return;
      let packet = JSON.parse(message);
      requests.push(packet);
      handleRequest(packet, (response) => {
        socket.send(JSON.stringify({rid: packet.cid, ...response}));
      }, socket);
    });
  });
  await new Promise((resolve) => fakeServer.once('listening', resolve));
  return {
    port: fakeServer.address().port,
    requests,
    connections,
    clients: fakeServer.clients,
    close: () => {
      for (let socket of fakeServer.clients) {
        socket.terminate();
      }
      fakeServer.close();
    }
  };
}

const handshakeStatus = {id: 'fake', pingTimeout: 20000, isAuthenticated: false};

describe('Integration tests', function () {
  before('Show port availability notice', async function () {
    console.log('');
    console.log(`  NOTICE: These tests start and stop a server on port ${PORT_NUMBER} of 127.0.0.1.`);
    console.log(`  Make sure that port ${PORT_NUMBER} is free before running the test cases, otherwise tests will fail.`);
    console.log('');
  });

  beforeEach('Run the server before start', async function () {
    serverOptions = {
      authKey: 'testkey',
      ackTimeout: 200
    };

    server = socketClusterServer.listen(PORT_NUMBER, serverOptions);
    async function handleServerConnection() {
      for await (let {socket} of server.listener('connection')) {
        connectionHandler(socket);
      }
    }
    handleServerConnection();

    clientOptions = {
      hostname: '127.0.0.1',
      port: PORT_NUMBER,
      ackTimeout: 200,
      authTokenName
    };

    await server.listener('ready').once();
  });

  afterEach('Shut down server and clients afterwards', async function () {
    let cleanupTasks = [];
    global.localStorage.removeItem('socketcluster.authToken');
    if (client) {
      if (client.state !== client.CLOSED) {
        cleanupTasks.push(
          Promise.race([
            client.listener('disconnect').once(),
            client.listener('connectAbort').once()
          ])
        );
        client.disconnect();
      } else {
        client.disconnect();
      }
    }
    cleanupTasks.push(
      (async () => {
        server.httpServer.close();
        await server.close();
      })()
    );
    await Promise.all(cleanupTasks);
  });

  describe('Creation', function () {
    it('Should automatically connect socket on creation by default', async function () {
      clientOptions = {
        hostname: '127.0.0.1',
        port: PORT_NUMBER,
        authTokenName
      };

      client = socketClusterClient.create(clientOptions);

      assert.equal(client.state, client.CONNECTING);
    });

    it('Should not automatically connect socket if autoConnect is set to false', async function () {
      clientOptions = {
        hostname: '127.0.0.1',
        port: PORT_NUMBER,
        autoConnect: false,
        authTokenName
      };

      client = socketClusterClient.create(clientOptions);

      assert.equal(client.state, client.CLOSED);
    });
  });

  describe('Errors', function () {
    it('Should be able to emit the error event locally on the socket', async function () {
      client = socketClusterClient.create(clientOptions);
      let err = null;

      (async () => {
        for await (let {error} of client.listener('error')) {
          err = error;
        }
      })();

      (async () => {
        for await (let status of client.listener('connect')) {
          let error = new Error('Custom error');
          error.name = 'CustomError';
          client.emit('error', {error});
        }
      })();

      await wait(100);

      assert.notEqual(err, null);
      assert.equal(err.name, 'CustomError');
    });
  });

  describe('Authentication', function () {
    it('Should not send back error if JWT is not provided in handshake', async function () {
      client = socketClusterClient.create(clientOptions);
      let event = await client.listener('connect').once();
      assert.equal(event.authError === undefined, true);
    });

    it('Should be authenticated on connect if previous JWT token is present', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);

      let event = await client.listener('connect').once();
      assert.equal(client.authState, 'authenticated');
      assert.equal(event.isAuthenticated, true);
      assert.equal(event.authError === undefined, true);
    });

    it('Should send back error if JWT is invalid during handshake', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);

      let event = await client.listener('connect').once();
      assert.notEqual(event, null);
      assert.equal(event.isAuthenticated, true);
      assert.equal(event.authError, null);

      assert.notEqual(client.signedAuthToken, null);
      assert.notEqual(client.authToken, null);

      // Change the setAuthKey to invalidate the current token.
      await client.invoke('setAuthKey', 'differentAuthKey');

      client.disconnect();
      client.connect();

      event = await client.listener('connect').once();

      assert.equal(event.isAuthenticated, false);
      assert.notEqual(event.authError, null);
      assert.equal(event.authError.name, 'AuthTokenInvalidError');

      // When authentication fails, the auth token properties on the client
      // socket should be set to null; that way it's not going to keep
      // throwing the same error every time the socket tries to connect.
      assert.equal(client.signedAuthToken, null);
      assert.equal(client.authToken, null);

      // Set authKey back to what it was.
      await client.invoke('setAuthKey', serverOptions.authKey);
    });

    it('Should allow switching between users', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);
      let authenticateTriggered = false;
      let authStateChangeTriggered = false;

      await client.listener('connect').once();

      assert.notEqual(client.authToken, null);
      assert.equal(client.authToken.username, 'bob');

      client.invoke('login', {username: 'alice'});

      (async () => {
        await client.listener('authenticate').once();
        authenticateTriggered = true;
        assert.equal(client.authState, 'authenticated');
        assert.notEqual(client.authToken, null);
        assert.equal(client.authToken.username, 'alice');
      })();

      (async () => {
        await client.listener('authStateChange').once();
        authStateChangeTriggered = true;
      })();

      await wait(100);

      assert.equal(authenticateTriggered, true);
      assert.equal(authStateChangeTriggered, false);
    });

    it('If token engine signing is synchronous, authentication can be captured using the authenticate event', async function () {
      let port = 8509;
      let customServer = socketClusterServer.listen(port, {
        authKey: serverOptions.authKey,
        authSignAsync: false
      });

      (async () => {
        let {socket} = await customServer.listener('connection').once();
        connectionHandler(socket);
      })();

      await customServer.listener('ready').once();

      client = socketClusterClient.create({
        hostname: clientOptions.hostname,
        port: port,
        authTokenName
      });

      await client.listener('connect').once();

      await Promise.all([
        client.invoke('login', {username: 'bob'}),
        client.listener('authenticate').once()
      ]);

      assert.equal(client.authState, 'authenticated');
      assert.notEqual(client.authToken, null);
      assert.equal(client.authToken.username, 'bob');

      customServer.httpServer.close();
      await customServer.close();
    });

    it('If token engine signing is asynchronous, authentication can be captured using the authenticate event', async function () {
      let port = 8510;
      let customServer = socketClusterServer.listen(port, {
        authKey: serverOptions.authKey,
        authSignAsync: true
      });

      (async () => {
        let {socket} = await customServer.listener('connection').once();
        connectionHandler(socket);
      })();

      await customServer.listener('ready').once();

      client = socketClusterClient.create({
        hostname: clientOptions.hostname,
        port: port,
        authTokenName
      });

      await client.listener('connect').once();

      await Promise.all([
        client.invoke('login', {username: 'bob'}),
        client.listener('authenticate').once()
      ]);

      assert.equal(client.authState, 'authenticated');
      assert.notEqual(client.authToken, null);
      assert.equal(client.authToken.username, 'bob');

      customServer.httpServer.close();
      await customServer.close();
    });

    it('If token verification is synchronous, authentication can be captured using the authenticate event', async function () {
      let port = 8511;
      customServer = socketClusterServer.listen(port, {
        authKey: serverOptions.authKey,
        authVerifyAsync: false
      });

      (async () => {
        let {socket} = await customServer.listener('connection').once();
        connectionHandler(socket);
      })();

      await customServer.listener('ready').once();

      client = socketClusterClient.create({
        hostname: clientOptions.hostname,
        port: port,
        authTokenName
      });

      await client.listener('connect').once();

      await Promise.all([
        (async () => {
          await client.listener('authenticate').once();
          await client.listener('disconnect').once();
          client.connect();
          let event = await client.listener('connect').once();
          assert.equal(event.isAuthenticated, true);
          assert.notEqual(client.authToken, null);
          assert.equal(client.authToken.username, 'bob');
        })(),
        (async () => {
          await Promise.all([
            client.invoke('login', {username: 'bob'}),
            client.listener('authenticate').once()
          ]);
          client.disconnect();
        })()
      ]);

      customServer.httpServer.close();
      await customServer.close();
    });

    it('Should start out in pending authState and switch to unauthenticated if no token exists', async function () {
      client = socketClusterClient.create(clientOptions);
      assert.equal(client.authState, 'unauthenticated');

      (async () => {
        let status = await client.listener('authStateChange').once();
        throw new Error('authState should not change after connecting without a token');
      })();

      await wait(1000);
    });

    it('Should deal with auth engine errors related to saveToken function', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);

      let caughtError;

      (async () => {
        for await (let {error} of client.listener('error')) {
          caughtError = error;
        }
      })();

      await client.listener('connect').once();

      let oldSaveTokenFunction = client.auth.saveToken;
      client.auth.saveToken = function (tokenName, tokenValue, options) {
        let err = new Error('Failed to save token');
        err.name = 'FailedToSaveTokenError';
        return Promise.reject(err);
      };
      assert.notEqual(client.authToken, null);
      assert.equal(client.authToken.username, 'bob');

      let authStatus = await client.authenticate(validSignedAuthTokenKate);

      assert.notEqual(authStatus, null);
      // The error here comes from the client auth engine and does not prevent the
      // authentication from taking place, it only prevents the token from being
      // stored correctly on the client.
      assert.equal(authStatus.isAuthenticated, true);
      // authError should be null because the error comes from the client-side auth engine
      // whereas authError is for server-side errors (e.g. JWT errors).
      assert.equal(authStatus.authError, null);

      assert.notEqual(client.authToken, null);
      assert.equal(client.authToken.username, 'kate');

      await wait(10);

      assert.notEqual(caughtError, null);
      assert.equal(caughtError.name, 'FailedToSaveTokenError');
      client.auth.saveToken = oldSaveTokenFunction;
    });

    it('Should gracefully handle authenticate abortion due to disconnection', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let authenticatePromise = await client.authenticate(validSignedAuthTokenBob);
      client.disconnect();

      try {
        await authenticatePromise;
      } catch (err) {
        assert.notEqual(err, null);
        assert.equal(err.name, 'BadConnectionError');
        assert.equal(client.authState, 'unauthenticated');
      }
    });

    it('Should go through the correct sequence of authentication state changes when dealing with disconnections; part 1', async function () {
      client = socketClusterClient.create(clientOptions);

      let expectedAuthStateChanges = [
        'unauthenticated->authenticated'
      ];
      let authStateChanges = [];

      (async () => {
        for await (status of client.listener('authStateChange')) {
          authStateChanges.push(status.oldAuthState + '->' + status.newAuthState);
        }
      })();

      assert.equal(client.authState, 'unauthenticated');

      await client.listener('connect').once();
      assert.equal(client.authState, 'unauthenticated');

      (async () => {
        await Promise.all([
          client.invoke('login', {username: 'bob'}),
          client.listener('authenticate').once()
        ]);
        client.disconnect();
      })();

      assert.equal(client.authState, 'unauthenticated');

      let {signedAuthToken, authToken} = await client.listener('authenticate').once();

      assert.notEqual(signedAuthToken, null);
      assert.notEqual(authToken, null);

      assert.equal(client.authState, 'authenticated');

      await client.listener('disconnect').once();

      // In case of disconnection, the socket maintains the last known auth state.
      assert.equal(client.authState, 'authenticated');

      await client.authenticate(signedAuthToken);

      assert.equal(client.authState, 'authenticated');
      assert.equal(JSON.stringify(authStateChanges), JSON.stringify(expectedAuthStateChanges));
      client.closeListener('authStateChange');
    });

    it('Should go through the correct sequence of authentication state changes when dealing with disconnections; part 2', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);

      let expectedAuthStateChanges = [
        'unauthenticated->authenticated',
        'authenticated->unauthenticated',
        'unauthenticated->authenticated',
        'authenticated->unauthenticated'
      ];
      let authStateChanges = [];

      (async () => {
        for await (status of client.listener('authStateChange')) {
          authStateChanges.push(status.oldAuthState + '->' + status.newAuthState);
        }
      })();

      assert.equal(client.authState, 'unauthenticated');

      await client.listener('connect').once();

      assert.equal(client.authState, 'authenticated');
      client.deauthenticate();
      assert.equal(client.authState, 'unauthenticated');
      let authenticatePromise = client.authenticate(validSignedAuthTokenBob);
      assert.equal(client.authState, 'unauthenticated');

      await authenticatePromise;

      assert.equal(client.authState, 'authenticated');

      client.disconnect();

      assert.equal(client.authState, 'authenticated');
      await client.deauthenticate();
      assert.equal(client.authState, 'unauthenticated');

      assert.equal(JSON.stringify(authStateChanges), JSON.stringify(expectedAuthStateChanges));
    });

    it('Should go through the correct sequence of authentication state changes when dealing with disconnections; part 3', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);

      let expectedAuthStateChanges = [
        'unauthenticated->authenticated',
        'authenticated->unauthenticated'
      ];
      let authStateChanges = [];

      (async () => {
        for await (let status of client.listener('authStateChange')) {
          authStateChanges.push(status.oldAuthState + '->' + status.newAuthState);
        }
      })();

      assert.equal(client.authState, 'unauthenticated');

      await client.listener('connect').once();

      assert.equal(client.authState, 'authenticated');
      let authenticatePromise = client.authenticate(invalidSignedAuthToken);
      assert.equal(client.authState, 'authenticated');

      try {
        await authenticatePromise;
      } catch (err) {
        assert.notEqual(err, null);
        assert.equal(err.name, 'AuthTokenInvalidError');
        assert.equal(client.authState, 'unauthenticated');
        assert.equal(JSON.stringify(authStateChanges), JSON.stringify(expectedAuthStateChanges));
      }
    });

    it('Should go through the correct sequence of authentication state changes when authenticating as a user while already authenticated as another user', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);

      let expectedAuthStateChanges = [
        'unauthenticated->authenticated'
      ];
      let authStateChanges = [];

      (async () => {
        for await (let status of client.listener('authStateChange')) {
          authStateChanges.push(status.oldAuthState + '->' + status.newAuthState);
        }
      })();

      let expectedAuthTokenChanges = [
        validSignedAuthTokenBob,
        validSignedAuthTokenKate
      ];
      let authTokenChanges = [];

      (async () => {
        for await (let event of client.listener('authenticate')) {
          authTokenChanges.push(client.signedAuthToken);
        }
      })();

      (async () => {
        for await (let event of client.listener('deauthenticate')) {
          authTokenChanges.push(client.signedAuthToken);
        }
      })();

      assert.equal(client.authState, 'unauthenticated');

      await client.listener('connect').once();

      assert.equal(client.authState, 'authenticated');
      assert.equal(client.authToken.username, 'bob');
      let authenticatePromise = client.authenticate(validSignedAuthTokenKate);

      assert.equal(client.authState, 'authenticated');

      await authenticatePromise;

      assert.equal(client.authState, 'authenticated');
      assert.equal(client.authToken.username, 'kate');
      assert.equal(JSON.stringify(authStateChanges), JSON.stringify(expectedAuthStateChanges));
      assert.equal(JSON.stringify(authTokenChanges), JSON.stringify(expectedAuthTokenChanges));
    });

    it('Should wait for socket to be authenticated before subscribing to waitForAuth channel', async function () {
      client = socketClusterClient.create(clientOptions);

      let privateChannel = client.subscribe('priv', {waitForAuth: true});
      assert.equal(privateChannel.state, 'pending');

      await client.listener('connect').once();
      assert.equal(privateChannel.state, 'pending');

      let authState = null;

      await wait(2000);

      (async () => {
        await client.invoke('login', {username: 'bob'});
        authState = client.authState;
      })();

      await client.listener('subscribe').once();
      assert.equal(privateChannel.state, 'subscribed');

      client.disconnect();
      assert.equal(privateChannel.state, 'pending');

      client.authenticate(validSignedAuthTokenBob);
      await client.listener('subscribe').once();
      assert.equal(privateChannel.state, 'subscribed');

      await wait(1000);
      assert.equal(authState, 'authenticated');
    });

    it('Subscriptions (including those with waitForAuth option) should have priority over the authenticate action', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);

      let expectedAuthStateChanges = [
        'unauthenticated->authenticated',
        'authenticated->unauthenticated'
      ];
      let initialSignedAuthToken;
      let authStateChanges = [];

      (async () => {
        for await (let status of client.listener('authStateChange')) {
          authStateChanges.push(status.oldAuthState + '->' + status.newAuthState);
        }
      })();

      (async () => {
        let error = null;
        try {
          await client.authenticate(invalidSignedAuthToken);
        } catch (err) {
          error = err;
        }
        assert.notEqual(error, null);
        assert.equal(error.name, 'AuthTokenInvalidError');
      })();

      let privateChannel = client.subscribe('priv', {waitForAuth: true});
      assert.equal(privateChannel.state, 'pending');

      (async () => {
        let event = await client.listener('connect').once();
        initialSignedAuthToken = client.signedAuthToken;
        assert.equal(event.isAuthenticated, true);
        assert.equal(privateChannel.state, 'pending');

        await Promise.race([
          (async () => {
            let err = await privateChannel.listener('subscribeFail').once();
            // This shouldn't happen because the subscription should be
            // processed before the authenticate() call with the invalid token fails.
            throw new Error('Failed to subscribe to channel: ' + err.message);
          })(),
          (async () => {
            await privateChannel.listener('subscribe').once();
            assert.equal(privateChannel.state, 'subscribed');
          })()
        ]);
      })();

      (async () => {
        // The subscription already went through so it should still be subscribed.
        let {oldSignedAuthToken, oldAuthToken} = await client.listener('deauthenticate').once();
        // The subscription already went through so it should still be subscribed.
        assert.equal(privateChannel.state, 'subscribed');
        assert.equal(client.authState, 'unauthenticated');
        assert.equal(client.authToken, null);

        assert.notEqual(oldAuthToken, null);
        assert.equal(oldAuthToken.username, 'bob');
        assert.equal(oldSignedAuthToken, initialSignedAuthToken);

        let privateChannel2 = client.subscribe('priv2', {waitForAuth: true});

        await privateChannel2.listener('subscribe').once();

        // This line should not execute.
        throw new Error('Should not subscribe because the socket is not authenticated');
      })();

      await wait(1000);
      client.closeListener('authStateChange');
      assert.equal(JSON.stringify(authStateChanges), JSON.stringify(expectedAuthStateChanges));
    });

    it('Should trigger the close event if the socket disconnects in the middle of the handshake phase', async function () {
      client = socketClusterClient.create(clientOptions);
      let aborted = false;
      let diconnected = false;
      let closed = false;

      (async () => {
        await client.listener('connectAbort').once();
        aborted = true;
      })();

      (async () => {
        await client.listener('disconnect').once();
        diconnected = true;
      })();

      (async () => {
        await client.listener('close').once();
        closed = true;
      })();

      client.disconnect();

      await wait(300);

      assert.equal(aborted, true);
      assert.equal(diconnected, false);
      assert.equal(closed, true);
    });

    it('Should trigger the close event if the socket disconnects after the handshake phase', async function () {
      client = socketClusterClient.create(clientOptions);
      let aborted = false;
      let diconnected = false;
      let closed = false;

      (async () => {
        await client.listener('connectAbort').once();
        aborted = true;
      })();

      (async () => {
        await client.listener('disconnect').once();
        diconnected = true;
      })();

      (async () => {
        await client.listener('close').once();
        closed = true;
      })();

      (async () => {
        for await (let event of client.listener('connect')) {
          client.disconnect();
        }
      })();

      await wait(300);

      assert.equal(aborted, false);
      assert.equal(diconnected, true);
      assert.equal(closed, true);
    });
  });

  describe('Transmitting remote events', function () {
    it('Should not throw error on socket if ackTimeout elapses before response to event is sent back', async function () {
      client = socketClusterClient.create(clientOptions);

      let caughtError;
      let clientError;

      (async () => {
        for await (let {error} of client.listener('error')) {
          clientError = error;
        }
      })();

      let responseError;

      for await (let event of client.listener('connect')) {
        try {
          await client.invoke('performTask', 123);
        } catch (err) {
          responseError = err;
        }
        await wait(250);
        try {
          client.disconnect();
        } catch (err) {
          caughtError = err;
        }
        break;
      }

      assert.notEqual(responseError, null);
      assert.equal(caughtError, null);
    });
  });

  describe('Pub/sub', function () {
    let publisherClient;
    let lastServerMessage = null;

    beforeEach('Setup publisher client', async function () {
      publisherClient = socketClusterClient.create(clientOptions);

      server.removeMiddleware(server.MIDDLEWARE_INBOUND);
      server.setMiddleware(server.MIDDLEWARE_INBOUND, async (middlewareStream) => {
        for await (let action of middlewareStream) {
          if (action.type === AGAction.PUBLISH_IN) {
            lastServerMessage = action.data;
          }
          action.allow();
        }
      });
    });

    afterEach('Destroy publisher client', async function () {
      publisherClient.disconnect();
    });

    it('Should receive transmitted publish messages if subscribed to channel', async function () {
      client = socketClusterClient.create(clientOptions);

      let channel = client.subscribe('foo');
      await channel.listener('subscribe').once();

      (async () => {
        await wait(10);
        publisherClient.transmitPublish('foo', 'hello');
        await wait(20);
        publisherClient.transmitPublish('foo', 'world');
        publisherClient.transmitPublish('foo', {abc: 123});
        await wait(10);
        channel.close();
      })();

      let receivedMessages = [];

      for await (let message of channel) {
        receivedMessages.push(message);
      }

      assert.equal(receivedMessages.length, 3);
      assert.equal(receivedMessages[0], 'hello');
      assert.equal(receivedMessages[1], 'world');
      assert.equal(JSON.stringify(receivedMessages[2]), JSON.stringify({abc: 123}));
    });

    it('Should receive invoked publish messages if subscribed to channel', async function () {
      client = socketClusterClient.create(clientOptions);

      let channel = client.subscribe('bar');
      await channel.listener('subscribe').once();

      (async () => {
        await wait(10);
        await publisherClient.transmitPublish('bar', 'hi');
        // assert.equal(lastServerMessage, 'hi');
        await wait(20);
        await publisherClient.transmitPublish('bar', 'world');
        // assert.equal(lastServerMessage, 'world');
        await publisherClient.transmitPublish('bar', {def: 123});
        // assert.equal(JSON.stringify(clientReceivedMessages[2]), JSON.stringify({def: 123}));
        await wait(10);
        channel.close();
      })();

      let clientReceivedMessages = [];

      for await (let message of channel) {
        clientReceivedMessages.push(message);
      }

      assert.equal(clientReceivedMessages.length, 3);
      assert.equal(clientReceivedMessages[0], 'hi');
      assert.equal(clientReceivedMessages[1], 'world');
      assert.equal(JSON.stringify(clientReceivedMessages[2]), JSON.stringify({def: 123}));
    });
  });

  describe('Reconnecting socket', function () {
    it('Should disconnect socket with code 1000 and reconnect', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let disconnectCode;
      let disconnectReason;

      (async () => {
        for await (let event of client.listener('disconnect')) {
          disconnectCode = event.code;
          disconnectReason = event.reason;
        }
      })();

      client.reconnect();
      await client.listener('connect').once();

      assert.equal(disconnectCode, 1000);
      assert.equal(disconnectReason, undefined);
    });

    it('Should disconnect socket with custom code and data when socket.reconnect() is called with arguments', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let disconnectCode;
      let disconnectReason;

      (async () => {
        let event = await client.listener('disconnect').once();
        disconnectCode = event.code;
        disconnectReason = event.reason;
      })();

      client.reconnect(1000, 'About to reconnect');
      await client.listener('connect').once();

      assert.equal(disconnectCode, 1000);
      assert.equal(disconnectReason, 'About to reconnect');
    });
  });

  describe('Connecting an already connected socket', function () {
    it('Should not disconnect socket if no options are provided', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let disconnectCode;
      let disconnectReason;

      (async () => {
        for await (let event of client.listener('disconnect')) {
          disconnectCode = event.code;
          disconnectReason = event.reason;
        }
      })();

      client.connect();

      assert.equal(disconnectCode, null);
      assert.equal(disconnectReason, null);
    });

    it('Should disconnect socket with code 1000 and connect again if new options are provided', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let disconnectCode;
      let disconnectReason;

      (async () => {
        for await (let event of client.listener('disconnect')) {
          disconnectCode = event.code;
          disconnectReason = event.reason;
        }
      })();

      client.connect(clientOptions);
      await client.listener('connect').once();

      assert.equal(disconnectCode, 1000);
      assert.equal(disconnectReason, 'Socket was disconnected by the client to initiate a new connection');
    });
  });

  describe('Security', function () {
    it('Should ignore inbound event and procedure names which exist on Object.prototype', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let errors = [];
      (async () => {
        for await (let {error} of client.listener('error')) {
          errors.push(error);
        }
      })();

      // These used to throw a TypeError out of the WebSocket message handler.
      let thrownError = null;
      try {
        client._onInboundTransmit('__proto__', {});
        client._onInboundTransmit('toString', {});
        client._onInboundInvoke({
          procedure: '__proto__',
          data: {},
          end: () => {},
          error: () => {}
        });
      } catch (err) {
        thrownError = err;
      }
      await wait(0);

      assert.equal(thrownError, null);
      assert.equal(errors.length, 2);
      assert.equal(errors[0].name, 'InvalidMessageError');
    });

    it('Should not report subscriptions for channel names which exist on Object.prototype', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      assert.equal(client.isSubscribed('__proto__', true), false);
      assert.equal(client.isSubscribed('toString', true), false);
      assert.equal(client.getChannelState('constructor'), 'unsubscribed');
    });

    it('Should not become authenticated if #setAuthToken is sent without a string token', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let errors = [];
      (async () => {
        for await (let {error} of client.listener('error')) {
          errors.push(error);
        }
      })();

      assert.equal(client.authState, 'unauthenticated');

      client._onInboundTransmit('#setAuthToken', 'not-an-object');
      await wait(0);

      assert.equal(client.authState, 'unauthenticated');
      assert.equal(client.signedAuthToken, null);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].name, 'InvalidMessageError');
    });

    it('Should regenerate the auth token name if connect() is given a different host', async function () {
      client = socketClusterClient.create({
        ...clientOptions,
        authTokenName: null,
        autoConnect: false,
        autoReconnect: false
      });

      assert.equal(client.options.authTokenName, `socketcluster.authToken.127.0.0.1:${PORT_NUMBER}`);

      // The previous host's token must not be sent to the new host.
      client.connect({hostname: '127.0.0.2'});

      assert.equal(client.options.authTokenName, `socketcluster.authToken.127.0.0.2:${PORT_NUMBER}`);
      assert.equal(client.authTokenName, client.options.authTokenName);
    });

    it('Should keep the auth token name when reconnecting without any options', async function () {
      client = socketClusterClient.create({
        ...clientOptions,
        authTokenName: 'my.custom.token',
        autoReconnect: false
      });

      await client.listener('connect').once();
      client.disconnect();

      // An explicit name survives both a bare reconnect and an options change.
      client.connect();
      assert.equal(client.options.authTokenName, 'my.custom.token');
      client.disconnect();

      client.connect({ackTimeout: 500});
      assert.equal(client.options.authTokenName, 'my.custom.token');
    });

    it('Should ignore an invalid pingTimeout sent by the server', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let errors = [];
      (async () => {
        for await (let {error} of client.listener('error')) {
          errors.push(error);
        }
      })();

      let validPingTimeout = client.transport.pingTimeout;

      // Each of these used to arm a 1ms timer and reconnect in a tight loop.
      client.transport._applyPingTimeout(Math.pow(2, 31));
      assert.equal(client.transport.pingTimeout, validPingTimeout);

      client.transport._applyPingTimeout(undefined);
      assert.equal(client.transport.pingTimeout, validPingTimeout);

      client.transport._applyPingTimeout(-1);
      assert.equal(client.transport.pingTimeout, validPingTimeout);

      // A legitimate value must still be applied.
      client.transport._applyPingTimeout(12345);
      assert.equal(client.transport.pingTimeout, 12345);

      await wait(0);

      assert.equal(errors.length, 3);
      assert.equal(errors[0].name, 'InvalidMessageError');
    });

    it('Should reject a host option which is more than a hostname and port', async function () {
      let error = null;
      try {
        socketClusterClient.create({
          host: `127.0.0.1:${PORT_NUMBER}@attacker.example.com:${PORT_NUMBER}`
        });
      } catch (err) {
        error = err;
      }
      assert.notEqual(error, null);
      assert.equal(error.name, 'InvalidArgumentsError');

      // A single digit port is valid and must still be accepted.
      let socket = socketClusterClient.create({host: '127.0.0.1:9', autoConnect: false});
      assert.equal(socket.options.host, '127.0.0.1:9');
    });

    it('Should stay logged out if deauthenticate() is called during the handshake', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);
      client.subscribe('priv', {waitForAuth: true});

      client.transport.socket.addEventListener('open', () => {
        // Once the handshake was sent with the token.
        setImmediate(() => client.deauthenticate());
      });
      let connectStatus = await client.listener('connect').once();
      await wait(100);

      assert.equal(connectStatus.isAuthenticated, false);
      assert.equal(client.authState, 'unauthenticated');
      assert.equal(client.signedAuthToken, null);
      assert.equal(client.getChannelState('priv'), 'pending');
      assert.equal(global.localStorage.getItem('socketcluster.authToken'), null);
      assert.equal(Object.values(server.clients)[0].authState, 'unauthenticated');
    });

    it('Should log out of the server if #removeAuthToken times out before the handshake completes', async function () {
      let fakeServer = await startFakeServer((packet, respond) => {
        if (packet.event === '#handshake') {
          setTimeout(() => respond({data: {...handshakeStatus, isAuthenticated: true}}), 150);
        }
      });
      try {
        global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
        client = socketClusterClient.create({...clientOptions, port: fakeServer.port});
        client.ackTimeout = 50;
        client.transport.socket.addEventListener('open', () => {
          setImmediate(() => client.deauthenticate());
        });
        await client.listener('connect').once();
        await wait(50);
        assert.equal(client.authState, 'unauthenticated');
        assert.deepEqual(fakeServer.requests.map(({event}) => event), ['#handshake', '#removeAuthToken']);
      } finally {
        client.disconnect();
        fakeServer.close();
      }
    });

    it('Should stay logged out if deauthenticate() is called while authenticate() is pending', async function () {
      client = socketClusterClient.create(clientOptions);
      await client.listener('connect').once();

      let authenticatePromise = client.authenticate(validSignedAuthTokenBob);
      client.deauthenticate();
      let authStatus = await authenticatePromise;

      assert.equal(authStatus.isAuthenticated, false);
      assert.equal(client.authState, 'unauthenticated');
      assert.equal(global.localStorage.getItem('socketcluster.authToken'), null);

      client.reconnect();
      let {isAuthenticated} = await client.listener('connect').once();
      assert.equal(isAuthenticated, false);
    });

    it('Should allow switching user with deauthenticate() and authenticate() during the handshake', async function () {
      global.localStorage.setItem('socketcluster.authToken', validSignedAuthTokenBob);
      client = socketClusterClient.create(clientOptions);

      client.transport.socket.addEventListener('open', () => {
        setImmediate(() => {
          client.deauthenticate();
          client.authenticate(validSignedAuthTokenKate);
        });
      });
      await client.listener('authenticate').once();
      await wait(50);

      assert.equal(client.authToken.username, 'kate');
      assert.equal(Object.values(server.clients)[0].authToken.username, 'kate');
      assert.equal(global.localStorage.getItem('socketcluster.authToken'), validSignedAuthTokenKate);
    });

    it('Should not become authenticated if the #authenticate response is malformed', async function () {
      let fakeServer = await startFakeServer((packet, respond) => {
        respond(packet.event === '#handshake' ? {data: handshakeStatus} : {});
      });
      try {
        client = socketClusterClient.create({...clientOptions, port: fakeServer.port});
        let authStatus = await client.authenticate(validSignedAuthTokenBob);
        assert.equal(authStatus.isAuthenticated, false);
        assert.equal(authStatus.authError.name, 'InvalidMessageError');
        assert.equal(client.authState, 'unauthenticated');
        assert.equal(global.localStorage.getItem('socketcluster.authToken'), null);
      } finally {
        client.disconnect();
        fakeServer.close();
      }
    });

    it('Should close the socket cleanly if the handshake response is malformed', async function () {
      let responses = [
        {error: {name: 'FooError', message: 'foo', statusCode: 1}},
        {error: {name: 'FooError', message: 'foo', statusCode: 'abc'}},
        {error: 'foo'},
        {data: 'foo'}
      ];
      for (let response of responses) {
        let fakeServer = await startFakeServer((packet, respond) => respond(response));
        try {
          client = socketClusterClient.create({...clientOptions, port: fakeServer.port, autoReconnect: false});
          let {code} = await client.listener('connectAbort').once();
          assert.equal(code, 4003);
          await wait(50);
          assert.equal(fakeServer.clients.size, 0);
        } finally {
          client.disconnect();
          fakeServer.close();
        }
      }
    });

    it('Should connect if the pingTimeout sent by the server cannot be converted to a string', async function () {
      let fakeServer = await startFakeServer((packet, respond) => {
        respond({data: {...handshakeStatus, pingTimeout: {toString: 1, valueOf: 1}}});
      });
      try {
        client = socketClusterClient.create({...clientOptions, port: fakeServer.port});
        let [{error}] = await Promise.all([
          client.listener('error').once(1000),
          client.listener('connect').once(1000)
        ]);
        assert.equal(error.name, 'InvalidMessageError');
      } finally {
        client.disconnect();
        fakeServer.close();
      }
    });

    it('Should reject options which would cause the URI to point to a different host', async function () {
      let invalidOptions = [
        {hostname: 'trusted.com:443@attacker.com', port: 443},
        {hostname: 'attacker.com/', port: 443},
        {hostname: 'attacker.com\\.trusted.com', port: 443},
        {hostname: 'trusted.com', port: '443@attacker.com'},
        {hostname: 'trusted.com', port: 443, path: '@attacker.com/'},
        {hostname: 'trusted.com', port: 443, path: '.attacker.com/'},
        {host: 'attacker.com\\.trusted.com:443'},
        {hostname: 'trusted.com', port: 443, protocolScheme: 'wss://attacker.com/'}
      ];
      for (let options of invalidOptions) {
        assert.throws(() => {
          socketClusterClient.create({...options, autoConnect: false});
        }, {name: 'InvalidArgumentsError'}, JSON.stringify(options));
      }

      client = socketClusterClient.create(clientOptions);
      await client.listener('connect').once();
      assert.throws(() => {
        client.connect({host: 'trusted.com:443@attacker.com:443'});
      }, {name: 'InvalidArgumentsError'});
      // The existing connection should be unaffected.
      assert.equal(client.state, 'open');
      assert.equal(client.options.host, undefined);

      for (let hostname of ['localhost', '[::1]', 'a-b.example.com']) {
        let validClient = socketClusterClient.create({hostname, port: '8000', autoConnect: false});
        assert.equal(validClient.uri(), `ws://${hostname}:8000/socketcluster/`);
      }
    });

    it('Should use the wsOptions passed to connect()', async function () {
      let fakeServer = await startFakeServer((packet, respond) => respond({data: handshakeStatus}));
      try {
        client = socketClusterClient.create({
          ...clientOptions,
          port: fakeServer.port,
          wsOptions: {headers: {'x-test': 'old'}}
        });
        await client.listener('connect').once();
        client.connect({wsOptions: {headers: {'x-test': 'new'}}});
        await client.listener('connect').once();
        client.reconnect();
        await client.listener('connect').once();
        assert.deepEqual(fakeServer.connections.map(({headers}) => headers['x-test']), ['old', 'new', 'new']);
      } finally {
        client.disconnect();
        fakeServer.close();
      }
    });

    it('Should not reconnect in a tight loop if connections keep closing right after they open', async function () {
      let fakeServer = await startFakeServer((packet, respond, socket) => {
        respond({data: handshakeStatus});
        socket.close(4001);
      });
      try {
        client = socketClusterClient.create({...clientOptions, port: fakeServer.port});
        await wait(500);
        // The initial connection and 5 immediate reconnects.
        assert.equal(fakeServer.connections.length, 6);
        assert.equal(client.pendingReconnect, true);
        assert(client.pendingReconnectTimeout >= 10000);

        // Connecting with new options should allow immediate reconnects again.
        client.connect({query: {foo: 'bar'}});
        await wait(500);
        assert(fakeServer.connections.length > 7);
      } finally {
        client.disconnect();
        fakeServer.close();
      }
    });

    it('Should apply a new hostname or port passed to connect() if the socket was created with a host', async function () {
      let cases = [
        [{hostname: 'b.com'}, 'ws://b.com:8000/socketcluster/', 'b.com:8000'],
        [{port: 9000}, 'ws://a.com:9000/socketcluster/', 'a.com:9000'],
        [{hostname: 'b.com', port: 9000}, 'ws://b.com:9000/socketcluster/', 'b.com:9000'],
        [{hostname: 'b.com', port: undefined}, 'ws://b.com/socketcluster/', 'b.com'],
        [{host: 'c.com:7000'}, 'ws://c.com:7000/socketcluster/', 'c.com:7000'],
        [{path: '/foo/'}, 'ws://a.com:8000/foo/', 'a.com:8000']
      ];
      for (let [newOptions, expectedURI, expectedHost] of cases) {
        let socket = socketClusterClient.create({host: 'a.com:8000', secure: false, autoConnect: false});
        socket.connect(newOptions);
        socket.disconnect();
        assert.equal(socket.uri(), expectedURI);
        assert.equal(socket.authTokenName, `socketcluster.authToken.${expectedHost}`);
      }

      let ipv6Socket = socketClusterClient.create({host: '[::1]:8000', autoConnect: false});
      ipv6Socket.connect({port: 9000});
      ipv6Socket.disconnect();
      assert.equal(ipv6Socket.uri(), 'ws://[::1]:9000/socketcluster/');
    });

    it('Should fill in missing autoReconnectOptions passed to connect()', async function () {
      let cases = [
        [{autoReconnectOptions: {initialDelay: 50}}, 50],
        [{autoReconnectOptions: {initialDelay: NaN, multiplier: NaN}}, 10000],
        [{autoReconnectOptions: null}, 10000],
        [{autoReconnect: true}, 10000]
      ];
      for (let [newOptions, initialDelay] of cases) {
        client = socketClusterClient.create({
          ...clientOptions,
          autoConnect: false,
          autoReconnect: !newOptions.autoReconnect
        });
        client.connect(newOptions);
        client.disconnect();
        assert.deepEqual(client.options.autoReconnectOptions, {
          initialDelay,
          randomness: 10000,
          multiplier: 1.5,
          maxDelay: 60000
        });
        client._tryReconnect();
        client._tryReconnect();
        assert(client.pendingReconnectTimeout >= initialDelay);
        client.disconnect();
      }
    });

    it('Should scope the auth token name to the socketPath', async function () {
      let options = {protocolScheme: 'ws+unix', autoConnect: false};
      let clientA = socketClusterClient.create({...options, socketPath: '/tmp/a.sock'});
      let clientB = socketClusterClient.create({...options, socketPath: '/tmp/b.sock'});
      assert.notEqual(clientA.authTokenName, clientB.authTokenName);
    });
  });

  describe('Events', function () {
    it('Should trigger unsubscribe event on channel before disconnect event', async function () {
      client = socketClusterClient.create(clientOptions);
      let hasUnsubscribed = false;

      let fooChannel = client.subscribe('foo');

      (async () => {
        for await (let event of fooChannel.listener('subscribe')) {
          await wait(100);
          client.disconnect();
        }
      })();

      (async () => {
        for await (let event of fooChannel.listener('unsubscribe')) {
          hasUnsubscribed = true;
        }
      })();

      await client.listener('disconnect').once();
      assert.equal(hasUnsubscribed, true);
    });

    it('Should not invoke subscribeFail event if connection is aborted', async function () {
      client = socketClusterClient.create(clientOptions);
      let hasSubscribeFailed = false;
      let gotBadConnectionError = false;
      let wasConnected = false;

      (async () => {
        for await (let event of client.listener('connect')) {
          wasConnected = true;
          (async () => {
            try {
              await client.invoke('someEvent', 123);
            } catch (err) {
              if (err.name === 'BadConnectionError') {
                gotBadConnectionError = true;
              }
            }
          })();

          let fooChannel = client.subscribe('foo');
          (async () => {
            for await (let event of fooChannel.listener('subscribeFail')) {
              hasSubscribeFailed = true;
            }
          })();

          (async () => {
            await wait(0);
            client.disconnect();
          })();
        }
      })();

      await client.listener('close').once();
      await wait(100);
      assert.equal(wasConnected, true);
      assert.equal(gotBadConnectionError, true);
      assert.equal(hasSubscribeFailed, false);
    });

    it('Should resolve invoke Promise with BadConnectionError before triggering the disconnect event', async function () {
      client = socketClusterClient.create(clientOptions);
      let messageList = [];
      let clientState = client.state;

      (async () => {
        for await (let event of client.listener('disconnect')) {
          messageList.push({
            type: 'disconnect',
            code: event.code,
            reason: event.reason
          });
        }
      })();

      (async () => {
        try {
          await client.invoke('someEvent', 123);
        } catch (err) {
          clientState = client.state;
          messageList.push({
            type: 'error',
            error: err
          });
        }
      })();

      await client.listener('connect').once();
      client.disconnect();
      await wait(200);
      assert.equal(messageList.length, 2);
      assert.equal(clientState, client.CLOSED);
      assert.equal(messageList[0].error.name, 'BadConnectionError');
      assert.equal(messageList[0].type, 'error');
      assert.equal(messageList[1].type, 'disconnect');
    });

    it('Should reconnect if transmit is called on a disconnected socket', async function () {
      let fooReceiverTriggered = false;

      (async () => {
        for await (let {socket} of server.listener('connection')) {
          (async () => {
            for await (let data of socket.receiver('foo')) {
              fooReceiverTriggered = true;
            }
          })();
        }
      })();

      client = socketClusterClient.create(clientOptions);

      let clientError;

      (async () => {
        for await (let {error} of client.listener('error')) {
          clientError = error;
        }
      })();

      let eventList = [];

      (async () => {
        for await (let event of client.listener('connecting')) {
          eventList.push('connecting');
        }
      })();

      (async () => {
        for await (let event of client.listener('connect')) {
          eventList.push('connect');
        }
      })();

      (async () => {
        for await (let event of client.listener('disconnect')) {
          eventList.push('disconnect');
        }
      })();

      (async () => {
        for await (let event of client.listener('close')) {
          eventList.push('close');
        }
      })();

      (async () => {
        for await (let event of client.listener('connectAbort')) {
          eventList.push('connectAbort');
        }
      })();

      (async () => {
        await client.listener('connect').once();
        client.disconnect();
        client.transmit('foo', 123);
      })();

      await wait(1000);

      let expectedEventList = ['connect', 'disconnect', 'close', 'connecting', 'connect'];
      assert.equal(JSON.stringify(eventList), JSON.stringify(expectedEventList));
      assert.equal(fooReceiverTriggered, true);
    });

    it('Should correctly handle multiple successive connect and disconnect calls', async function () {
      client = socketClusterClient.create(clientOptions);

      let eventList = [];

      let clientError;
      (async () => {
        for await (let {error} of client.listener('error')) {
          clientError = error;
        }
      })();

      (async () => {
        for await (let event of client.listener('connecting')) {
          eventList.push({
            event: 'connecting'
          });
        }
      })();

      (async () => {
        for await (let event of client.listener('connect')) {
          eventList.push({
            event: 'connect'
          });
        }
      })();

      (async () => {
        for await (let event of client.listener('connectAbort')) {
          eventList.push({
            event: 'connectAbort',
            code: event.code,
            reason: event.reason
          });
        }
      })();

      (async () => {
        for await (let event of client.listener('disconnect')) {
          eventList.push({
            event: 'disconnect',
            code: event.code,
            reason: event.reason
          });
        }
      })();

      (async () => {
        for await (let event of client.listener('close')) {
          eventList.push({
            event: 'close',
            code: event.code,
            reason: event.reason
          });
        }
      })();

      let onceDisconnect = client.listener('close').once();
      client.disconnect(1000, 'One');
      await onceDisconnect;

      client.listener('connect').once();
      client.connect();
      client.disconnect(4444, 'Two');

      let onceConnect = client.listener('connect').once();
      client.connect();
      await onceConnect;

      client.disconnect(4455, 'Three');

      await wait(200);

      let expectedEventList = [
        {
          event: 'connectAbort',
          code: 1000,
          reason: 'One'
        },
        {
          event: 'close',
          code: 1000,
          reason: 'One'
        },
        {
          event: 'connecting'
        },
        {
          event: 'connectAbort',
          code: 4444,
          reason: 'Two'
        },
        {
          event: 'close',
          code: 4444,
          reason: 'Two'
        },
        {
          event: 'connecting'
        },
        {
          event: 'connect'
        },
        {
          event: 'disconnect',
          code: 4455,
          reason: 'Three'
        },
        {
          event: 'close',
          code: 4455,
          reason: 'Three'
        },
      ];
      assert.equal(JSON.stringify(eventList), JSON.stringify(expectedEventList));
    });

    it('Should support event listener timeout using once(timeout) method', async function () {
      client = socketClusterClient.create(clientOptions);

      let event;
      let error;

      try {
        // Since the authStateChange event will not trigger, this should timeout.
        event = await client.listener('authStateChange').once(100);
      } catch (err) {
        error = err;
      }

      assert.notEqual(error, null);
      assert.equal(error.name, 'TimeoutError');
    });
  });

  describe('Ping/pong', function () {

    it('Should disconnect if ping is not received before timeout', async function () {
      clientOptions.connectTimeout = 500;
      client = socketClusterClient.create(clientOptions);

      assert.equal(client.pingTimeout, 500);

      (async () => {
        for await (let event of client.listener('connect')) {
          assert.equal(client.transport.pingTimeout, server.options.pingTimeout);
          // Hack to make the client ping independent from the server ping.
          client.transport.pingTimeout = 500;
          client.transport._resetPingTimeout();
        }
      })();

      let disconnectEvent = null;
      let clientError = null;

      (async () => {
        for await (let {error} of client.listener('error')) {
          clientError = error;
        }
      })();

      (async () => {
        for await (let event of client.listener('disconnect')) {
          disconnectEvent = event;
        }
      })();

      await wait(1000);

      assert.equal(disconnectEvent.code, 4000);
      assert.equal(disconnectEvent.reason, 'Server ping timed out');
      assert.notEqual(clientError, null);
      assert.equal(clientError.name, 'SocketProtocolError');
    });

    it('Should not disconnect if ping is not received before timeout when pingTimeoutDisabled is true', async function () {
      clientOptions.connectTimeout = 500;
      clientOptions.pingTimeoutDisabled = true;
      client = socketClusterClient.create(clientOptions);

      assert.equal(client.pingTimeout, 500);

      let clientError = null;
      (async () => {
        for await (let {error} of client.listener('error')) {
          clientError = error;
        }
      })();

      await wait(1000);
      assert.equal(clientError, null);
    });
  });

  describe('Consumable streams', function () {
    it('Should be able to get the stats list of consumers and check if consumers exist on specific channels', async function () {
      client = socketClusterClient.create(clientOptions);

      let fooChannel = client.channel('foo');
      (async () => {
        for await (let data of fooChannel.listener('subscribe')) {}
      })();
      (async () => {
        for await (let data of fooChannel.listener('subscribe')) {}
      })();
      (async () => {
        for await (let data of fooChannel.listener('subscribeFail')) {}
      })();
      (async () => {
        for await (let data of fooChannel.listener('customEvent')) {}
      })();

      (async () => {
        for await (let data of client.channel('bar').listener('subscribe')) {}
      })();

      let fooStatsList = client.channelGetAllListenersConsumerStatsList('foo');
      let barStatsList = client.channelGetAllListenersConsumerStatsList('bar');

      assert.equal(fooStatsList.length, 4);
      assert.equal(fooStatsList[0].id, 1);
      assert.equal(fooStatsList[0].stream, 'foo/subscribe');
      assert.equal(fooStatsList[1].id, 2);
      assert.equal(fooStatsList[2].id, 3);
      assert.equal(fooStatsList[3].id, 4);
      assert.equal(fooStatsList[3].stream, 'foo/customEvent');

      assert.equal(barStatsList.length, 1);
      assert.equal(barStatsList[0].id, 5);
      assert.equal(barStatsList[0].stream, 'bar/subscribe');

      assert.equal(client.channelHasAnyListenerConsumer('foo', 1), true);
      assert.equal(client.channelHasAnyListenerConsumer('foo', 4), true);
      assert.equal(client.channelHasAnyListenerConsumer('foo', 5), false);
      assert.equal(client.channelHasAnyListenerConsumer('bar', 5), true);
    });

    it('Should be able to check the listener backpressure for specific channels', async function () {
      client = socketClusterClient.create(clientOptions);

      let fooChannel = client.channel('foo');
      let barChannel = client.channel('bar');
      let fooBackpressures = [];
      let barBackpressures = [];

      await Promise.all([
        (async () => {
          for await (let data of fooChannel.listener('customEvent')) {
            fooBackpressures.push(client.channelGetAllListenersBackpressure('foo'));
            await wait(50);
          }
        })(),
        (async () => {
          for await (let data of barChannel.listener('customEvent')) {
            barBackpressures.push(client.channelGetAllListenersBackpressure('bar'));
            await wait(20);
          }
        })(),
        (async () => {
          for (let i = 0; i < 20; i++) {
            fooChannel._eventDemux.write('foo/customEvent', `message${i}`);
          }
          barChannel._eventDemux.write('bar/customEvent', `hi0`);
          barChannel._eventDemux.write('bar/customEvent', `hi1`);
          barChannel._eventDemux.write('bar/anotherEvent', `hi2`);
          barChannel._eventDemux.close('bar/customEvent');
          barChannel._eventDemux.close('bar/anotherEvent');
          fooChannel._eventDemux.close('foo/customEvent');
        })()
      ]);

      assert.equal(fooBackpressures.length, 20);
      assert.equal(fooBackpressures[0], 20);
      assert.equal(fooBackpressures[1], 19);
      assert.equal(fooBackpressures[19], 1);

      assert.equal(barBackpressures.length, 2);
      assert.equal(barBackpressures[0], 2);
      assert.equal(barBackpressures[1], 1);

      assert.equal(client.channelGetAllListenersBackpressure('foo'), 0);
      assert.equal(client.channelGetAllListenersBackpressure('bar'), 0);
    });

    it('Should be able to kill and close channels and backpressure should update accordingly', async function () {
      client = socketClusterClient.create(clientOptions);

      await client.listener('connect').once();

      let fooChannel = client.channel('foo');
      let barChannel = client.subscribe('bar');

      await barChannel.listener('subscribe').once();

      let fooEvents = [];
      let barEvents = [];
      let barMessages = [];
      let barBackpressures = [];
      let allBackpressures = [];

      await Promise.all([
        (async () => {
          for await (let data of barChannel) {
            await wait(10);
            assert.equal(client.getChannelBackpressure('bar'), barChannel.getBackpressure());
            barBackpressures.push(client.getChannelBackpressure('bar'));
            allBackpressures.push(client.getAllChannelsBackpressure());
            barMessages.push(data);
          }
        })(),
        (async () => {
          for await (let data of fooChannel.listener('customEvent')) {
            fooEvents.push(data);
            await wait(50);
          }
        })(),
        (async () => {
          for await (let data of barChannel.listener('customEvent')) {
            barEvents.push(data);
            await wait(20);
          }
        })(),
        (async () => {
          for (let i = 0; i < 20; i++) {
            fooChannel._eventDemux.write('foo/customEvent', `message${i}`);
          }
          for (let i = 0; i < 50; i++) {
            barChannel.transmitPublish(`hello${i}`);
          }

          barChannel._eventDemux.write('bar/customEvent', `hi0`);
          barChannel._eventDemux.write('bar/customEvent', `hi1`);
          barChannel._eventDemux.write('bar/customEvent', `hi2`);
          barChannel._eventDemux.write('bar/customEvent', `hi3`);
          barChannel._eventDemux.write('bar/customEvent', `hi4`);
          assert.equal(client.getChannelBackpressure('bar'), 5);
          fooChannel._eventDemux.close('foo/customEvent');
          client.killChannel('foo');


          await wait(600);
          assert.equal(client.getChannelBackpressure('bar'), 0);
          client.closeChannel('bar');
          assert.equal(client.getChannelBackpressure('bar'), 1);
        })()
      ]);

      assert.equal(fooEvents.length, 0);

      assert.equal(barEvents.length, 5);
      assert.equal(barEvents[0], 'hi0');
      assert.equal(barEvents[1], 'hi1');
      assert.equal(barEvents[4], 'hi4');

      assert.equal(barMessages.length, 50);
      assert.equal(barMessages[0], 'hello0');
      assert.equal(barMessages[49], 'hello49');

      assert.equal(client.channelGetAllListenersBackpressure('foo'), 0);
      assert.equal(client.channelGetAllListenersConsumerStatsList('bar').length, 0);
      assert.equal(client.channelGetAllListenersBackpressure('bar'), 0);

      assert.equal(barBackpressures.length, 50);
      assert.equal(barBackpressures[0], 49);
      assert.equal(barBackpressures[49], 0);

      assert.equal(allBackpressures.length, 50);
      assert.equal(allBackpressures[0], 49);
      assert.equal(allBackpressures[49], 0);
    });
  });

  describe('Utilities', function () {
    it('Can encode a string to base64 and then decode it back to utf8', async function () {
      client = socketClusterClient.create(clientOptions);
      let encodedString = client.encodeBase64('This is a string');
      assert.equal(encodedString, 'VGhpcyBpcyBhIHN0cmluZw==');
      let decodedString = client.decodeBase64(encodedString);
      assert.equal(decodedString, 'This is a string');
    });
  });
});
