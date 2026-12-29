/**
 * Newline-delimited JSON over a socket: both sides of a connection read and write with this.
 * @param {import('node:net').Socket} socket
 * @param {(message: any) => void} onMessage each message of the other side; what is not JSON is left out
 * @returns {(message: any) => void} sends a message (nothing once the socket is closed)
 */
export function jsonLines(socket, onMessage) {
    let rest = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
            let message;
            try {
                message = JSON.parse(line);
            } catch {
                continue;
            }
            onMessage(message);
        }
    });
    return (message) => {
        if (socket.writable) socket.write(`${JSON.stringify(message)}\n`);
    };
}
