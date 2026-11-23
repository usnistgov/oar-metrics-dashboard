import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Subject } from 'rxjs';
import { MatDialog } from '@angular/material/dialog';
import { UntrackedDatasetsComponent } from './untracked-datasets.component';
import { MetricsService } from '../../services/metrics.service';
import { CatalogCoverage, DataSetMetric, RecordResult } from '../../models/metrics.models';

describe('UntrackedDatasetsComponent', () => {
  function setup(catalogError = false) {
    const untracked$ = new Subject<RecordResult[]>();
    const coverage$ = new Subject<CatalogCoverage>();
    TestBed.configureTestingModule({
      imports: [UntrackedDatasetsComponent],
      providers: [
        { provide: MatDialog, useValue: { open: () => undefined } },
        {
          provide: MetricsService,
          useValue: {
            untrackedDatasets$: untracked$,
            catalogCoverage$: coverage$,
            offCatalogDatasets$: new Subject<DataSetMetric[]>(),
            catalogError: signal(catalogError),
            loadErrorText: signal('The metrics service is busy. Try again in a minute.'),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(UntrackedDatasetsComponent);
    fixture.detectChanges();
    const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
    return { fixture, untracked$, text };
  }

  it('shows a spinner, not "every dataset has usage", while the catalog loads', () => {
    const { fixture, untracked$, text } = setup();
    expect(fixture.nativeElement.querySelector('mat-spinner')).toBeTruthy();
    expect(text()).not.toContain('Every catalog dataset');

    untracked$.next([{ ediid: 'x', title: 'Unused dataset' }]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('mat-spinner')).toBeNull();
    expect(text()).toContain('Unused dataset');
  });

  it('shows the load error when the catalog failed', () => {
    const { fixture, untracked$, text } = setup(true);
    untracked$.next([]);
    fixture.detectChanges();
    expect(text()).toContain('The metrics service is busy');
    expect(text()).not.toContain('Every catalog dataset');
  });
});
