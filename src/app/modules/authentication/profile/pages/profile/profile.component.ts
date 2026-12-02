import { Component, OnInit } from '@angular/core';
import { Router } from '@angular/router';
import { map, Observable } from 'rxjs';
import { AuthService } from 'src/app/core/services/authorization/auth.service';
import { IEEEuser } from 'src/app/shared/models/ieee-user/ieee-user';
import { roles } from 'src/app/shared/models/roles/roles.enum';
import {StaticSeoService} from "../../../../../core/services/seo/seo-static.service";

interface ProfileTab {
  title: string;
  link: string;
  isActive: boolean;
  icon: string;
  requiredRole?: roles; // Si se define, la tab solo se muestra a usuarios con ese rol
}

@Component({
  selector: 'app-profile',
  templateUrl: './profile.component.html',
  styleUrls: ['./profile.component.css']
})
export class ProfileComponent implements OnInit {

  url: string

  tabs: ProfileTab[] = [
    {
      title: "PROFILE.TABS.GENERAL",
      link: "general",
      isActive: true,
      icon: "user",
    },
    {
      title: "PROFILE.TABS.SECURITY",
      link: "security",
      isActive: true,
      icon: "lock",
    },
    {
      title: "PROFILE.TABS.BIOGRAPHY",
      link: "biography",
      isActive: true,
      icon: "address-card",
      requiredRole: roles.contentCreator,
    }
  ]

  user$: Observable<IEEEuser>;
  visibleTabs$: Observable<ProfileTab[]>;

  constructor(private router: Router, private authService: AuthService, private seoService: StaticSeoService) {
    this.user$ = this.authService.getCurrentUser();
    this.visibleTabs$ = this.user$.pipe(
      map(user => this.tabs.filter(tab => !tab.requiredRole || user?.roles?.includes(tab.requiredRole)))
    );
  }

  ngOnInit(): void {
    this.seoService.updateMetaTags('PROFILE.PAGETITLE', 'PROFILE.PAGEDESCRIPTION', ['PROFILE', 'IEEE', 'ITBA'])
    this.url = this.router.url;
    this.router.events.subscribe((val) => {
      this.url = this.router.url;
    });
  }

}
