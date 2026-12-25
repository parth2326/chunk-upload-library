import { DecimalPipe } from '@angular/common';
import { Component } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { injectChunkUpload, provideChunkUpload } from 'chunk-upload-client/angular';

@Component({
  selector: 'app-root',
  imports: [DecimalPipe],
  template: `
    @let state = uploader.state();
    <main>
      <h1>Angular upload</h1>
      <label>File <input type="file" (change)="choose($event)" /></label>
      <p>
        <progress max="100" [value]="state.progress"></progress>
        <span id="status">{{ state.status }}</span>
        <span id="percent">{{ state.progress | number: '1.0-0' }}</span>%,
        {{ state.speed / 1024 / 1024 | number: '1.1-1' }} MB/s
      </p>
      @if (state.error) {
        <p role="alert">{{ state.error.message }}</p>
      }
      <button (click)="uploader.pause()" [disabled]="state.status !== 'uploading'">Pause</button>
      <button (click)="uploader.resume()" [disabled]="state.status !== 'paused' && state.status !== 'error'">
        Resume
      </button>
      <button
        (click)="uploader.cancel()"
        [disabled]="state.status !== 'uploading' && state.status !== 'paused' && state.status !== 'error'"
      >
        Cancel
      </button>
    </main>
  `,
})
class App {
  protected readonly uploader = injectChunkUpload();

  protected choose(event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) this.uploader.upload(file);
  }
}

bootstrapApplication(App, {
  providers: [provideChunkUpload({ endpoint: '/uploads', parallel: 3 })],
}).catch((error) => console.error(error));
