#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Tyrian Sidecar used to be a Python app; it's a native program now (app/src-tauri).

Copies that update themselves from the Python version restart by running this file again, so
it starts the program that replaced it: ../tyrian-sidecar in the install folder.
"""
import os
import sys

here = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
exe = os.path.join(here, "tyrian-sidecar")
if not os.access(exe, os.X_OK):
    sys.exit("Tyrian Sidecar isn't installed here. Run linux/install.sh from a release (see README.md).")
os.execv(exe, [exe] + sys.argv[1:])
