-- M14: a seller can welcome new followers. Only adds a value; nothing existing changes.
ALTER TYPE "AutomationType" ADD VALUE IF NOT EXISTS 'NEW_FOLLOWER_WELCOME';
