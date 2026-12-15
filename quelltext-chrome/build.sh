#!/bin/sh
# Baut die Chrome-Fassung aus den gemeinsamen Quellen der Firefox-Fassung.
# In Chrome heißt das API-Objekt hier mfApi (Chrome hat inzwischen ein eigenes „browser“).
S=/home/claude/mebis-fortschritt
cp $S/csv.js $S/content.js $S/dashboard.css .
sed 's/\bbrowser\./mfApi./g' $S/background.js > background.js
sed 's/\bbrowser\./mfApi./g' $S/dashboard.js > dashboard.js
sed 's#<script src="dashboard.js"></script>#<script src="compat.js"></script>\n  <script src="dashboard.js"></script>#; s#<img src="icon.svg"#<img src="icon48.png"#' $S/dashboard.html > dashboard.html
