declare const secondsAhead: number;

const now = Date.now;

Date.now = () => now() + secondsAhead * 1000;
