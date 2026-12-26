"""Connect two stdio commands via anonymous pipes, without a listener or shared keys."""
import os
import subprocess
import sys


def relay(client, peer):
    read, write = os.pipe()
    with subprocess.Popen(peer, stdin=read, stdout=subprocess.PIPE) as server:
        os.close(read)
        with subprocess.Popen(client, stdin=server.stdout, stdout=write) as runner:
            os.close(write)
            server.stdout.close()
            if runner.wait() or server.wait():
                raise SystemExit("benchmark process failed")


if __name__ == "__main__":
    boundary = sys.argv.index("--")
    relay(sys.argv[1:boundary], sys.argv[boundary + 1:])
