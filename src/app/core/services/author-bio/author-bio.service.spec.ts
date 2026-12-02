import { TestBed } from '@angular/core/testing';

import { AuthorBioService } from './author-bio.service';

describe('AuthorBioService', () => {
    let service: AuthorBioService;

    beforeEach(() => {
        TestBed.configureTestingModule({});
        service = TestBed.inject(AuthorBioService);
    });

    it('should be created', () => {
        expect(service).toBeTruthy();
    });
});
