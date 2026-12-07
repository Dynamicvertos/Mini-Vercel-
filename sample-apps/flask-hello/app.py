import os
import socket
from flask import Flask, jsonify

app = Flask(__name__)

@app.route("/health")
def health():
    return jsonify(ok=True, hostname=socket.gethostname())

@app.route("/")
def index():
    return f"<h1>CloudForge Flask Sample App</h1><p>Container: {socket.gethostname()}</p>"

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)))
