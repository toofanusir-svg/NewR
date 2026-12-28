const dgram = require('dgram');

/**
 * Lightweight STUN-like UDP endpoint discovery server.
 * Peers send JSON: { type: "probe", token: "<peerToken>" }
 * Server replies with their observed public IP:port and stores it on the peer record.
 */
class UdpRendezvous {
  constructor(port, host = '0.0.0.0', onEndpointDiscovered = null) {
    this.port = port;
    this.host = host;
    this.onEndpointDiscovered = onEndpointDiscovered;
    this.socket = dgram.createSocket('udp4');
  }

  start() {
    return new Promise((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.on('message', (msg, rinfo) => {
        let parsed;
        try {
          parsed = JSON.parse(msg.toString('utf8'));
        } catch {
          return;
        }
        if (!parsed || parsed.type !== 'probe' || typeof parsed.token !== 'string') {
          return;
        }
        const endpoint = { ip: rinfo.address, port: rinfo.port };
        if (this.onEndpointDiscovered) {
          this.onEndpointDiscovered(parsed.token, endpoint);
        }
        const reply = Buffer.from(
          JSON.stringify({
            type: 'probe_ack',
            publicIp: rinfo.address,
            publicPort: rinfo.port,
          }),
          'utf8'
        );
        this.socket.send(reply, rinfo.port, rinfo.address);
      });

      this.socket.bind(this.port, this.host, () => {
        this.socket.off('error', reject);
        const addr = this.socket.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.port;
        resolve(this.actualPort);
      });
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // ignore
    }
  }
}

module.exports = { UdpRendezvous };
