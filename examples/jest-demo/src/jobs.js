// A background job that finishes after 5 to 35 ms.
class Job {
  constructor() {
    this.done = false;
  }

  start() {
    this.finished = new Promise((resolve) => {
      setTimeout(() => {
        this.done = true;
        resolve();
      }, 5 + Math.floor(Math.random() * 30));
    });
  }
}

exports.Job = Job;
exports.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
