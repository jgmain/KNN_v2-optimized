#!/usr/bin/env python3
"""
Startup script for the KNN + Louvain Clustering Web App
"""

import subprocess
import sys
import os
import webbrowser
import time
from threading import Timer

# Resolve important paths at module load to avoid issues inside threads
ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
BACK_DIR = os.path.dirname(os.path.abspath(__file__))
REQUIREMENTS_PATH = os.path.join(ROOT_DIR, "requirements.txt")
FRONT_INDEX_PATH = os.path.join(ROOT_DIR, "index.html")
APP_PATH = os.path.join(BACK_DIR, "app.py")
VENV_DIR = os.path.join(ROOT_DIR, ".venv")
VENV_PY = os.path.join(VENV_DIR, "Scripts", "python.exe") if os.name == "nt" else os.path.join(VENV_DIR, "bin", "python")
DEPS_MARKER = os.path.join(VENV_DIR, ".deps_installed")

def ensure_venv():
    """Create a local virtual environment if it doesn't exist."""
    if os.path.exists(VENV_PY):
        return True
    print("Creating virtual environment (.venv)...")
    try:
        subprocess.check_call([sys.executable, "-m", "venv", VENV_DIR])
        print("✅ Virtual environment created")
        return True
    except subprocess.CalledProcessError as e:
        print(f"❌ Error creating virtual environment: {e}")
        return False

def install_requirements():
    """Install required Python packages"""
    # Skip if we've already installed dependencies (marker file exists)
    if os.path.exists(DEPS_MARKER):
        print("Dependencies already installed. Skipping pip install.")
        return True

    print("Installing required packages...")
    try:
        # Prefer installing into the local venv
        python_exe = VENV_PY if os.path.exists(VENV_PY) else sys.executable
        subprocess.check_call([python_exe, "-m", "pip", "install", "--upgrade", "pip", "setuptools", "wheel"])
        # Install from requirements.txt (Python 3.13 compatible versions)
        subprocess.check_call([python_exe, "-m", "pip", "install", "-r", REQUIREMENTS_PATH])
        print("✅ All packages installed successfully!")
        # Write marker to skip next time
        try:
            with open(DEPS_MARKER, "w", encoding="utf-8") as f:
                f.write("ok")
        except Exception:
            pass
        return True
    except subprocess.CalledProcessError as e:
        print(f"❌ Error installing packages: {e}")
        return False

def start_flask_app():
    """Start the Flask backend"""
    print("Starting Flask backend...")
    try:
        # Start Flask app
        python_exe = VENV_PY if os.path.exists(VENV_PY) else sys.executable
        subprocess.Popen([python_exe, APP_PATH])
        print("✅ Flask backend started on http://localhost:5000")
        return True
    except Exception as e:
        print(f"❌ Error starting Flask app: {e}")
        return False

def open_browser():
    """Open the web browser to the frontend"""
    time.sleep(2)  # Wait for Flask to start
    html_path = FRONT_INDEX_PATH
    try:
        webbrowser.open(f"file://{html_path}")
        print("✅ Browser opened with the web app")
    except Exception as e:
        print(f"❌ Error opening browser: {e}")
        print(f"Please manually open: {html_path}")

def main():
    print("🚀 Starting KNN + Louvain Clustering Web App")
    print("=" * 50)

    # Step 1: Ensure local virtual environment
    if not ensure_venv():
        print("Please create a venv manually and try again.")
        return

    # Step 2: Install requirements
    if not install_requirements():
        print("Please install the requirements manually and try again.")
        return

    # Step 3: (Optional) You can generate a sample Excel file using create_sample.py
    print("(Optional) To generate a sample Excel file for testing, run: python create_sample.py")

    # Step 4: Start Flask backend
    if not start_flask_app():
        print("Please start the Flask app manually: python app.py")
        return

    # Step 5: Open browser
    Timer(3.0, open_browser).start()

    print("\n" + "=" * 50)
    print("🎉 Setup complete!")
    print("📝 Instructions:")
    print("1. The Flask backend is running on http://localhost:5000")
    print("2. The web app should open in your browser")
    print("3. Upload your Excel (.xlsx) file containing a multihot matrix (0s/1s)")
    print("   - Or generate a sample file first with: python create_sample.py")
    print("4. Adjust the K slider and click 'Run Clustering'")
    print("\n💡 To stop the app, press Ctrl+C in this terminal")

    try:
        # Keep the script running
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        print("\n👋 Shutting down...")

if __name__ == "__main__":
    main()
